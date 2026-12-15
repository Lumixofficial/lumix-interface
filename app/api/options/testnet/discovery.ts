import { scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  optionsAssets, optionsRpc, readOptionsLedgerTime, readOptionsSupport, verifyOptionsNetwork,
} from "../../../../components/options-contract";
import { optionsPairId, type OptionsPair, type TestnetOptionsPair } from "../../../../components/options-model";
import { resolveSpotToken } from "../../../../components/spot-contract-token";
import { SPOT_TESTNET_CURATED_ASSETS } from "../../../../components/spot-utils";

const network = "testnet";
const topics = ["pair_updated", "expiry_updated"] as const;
type Topic = typeof topics[number];
type Update = OptionsPair & { id: string; enabled: boolean; expiry?: number };
type ArchiveEvent = { id: string; contract: string; topics: string[]; bodyXdr: string };

async function archiveEvents(contractId: string, query: URLSearchParams): Promise<ArchiveEvent[]> {
  const response = await fetch(`https://api.stellar.expert/explorer/testnet/contract/${contractId}/events?${query}`, {
    cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`StellarExpert Options history returned HTTP ${response.status}.`);
  const result = await response.json();
  if (!Array.isArray(result?._embedded?.records)) throw new Error("Invalid StellarExpert Options history response.");
  return result._embedded.records;
}

function eventOrder(id: string) {
  const match = /^(\d+)-(\d+)$/.exec(id);
  if (!match) throw new Error("Invalid Stellar Options event cursor.");
  return [BigInt(match[1]), Number(match[2])] as const;
}

function eventLedger(id: string) {
  return Number(eventOrder(id)[0] >> BigInt(32));
}

function decodeUpdate(id: string, topic: Topic, body: xdr.ScVal): Update {
  const { base, quote, enabled, expiry } = scValToNative(body) ?? {};
  if (typeof base !== "string" || !StrKey.isValidContract(base) || typeof quote !== "string" ||
    !StrKey.isValidContract(quote) || typeof enabled !== "boolean") {
    throw new Error("Invalid Options pair update in Stellar history.");
  }
  if (topic === "pair_updated") return { id, base, quote, enabled };
  if (typeof expiry !== "bigint" || expiry <= BigInt(0) || expiry > BigInt(8_640_000_000_000)) {
    throw new Error("Invalid Options expiry update in Stellar history.");
  }
  return { id, base, quote, enabled, expiry: Number(expiry) };
}

async function archiveUpdates(contractId: string, topic: Topic) {
  const query = new URLSearchParams({ topic, order: "asc", limit: "100" });
  const updates: Update[] = [];
  for (;;) {
    const page = await archiveEvents(contractId, query);
    for (const event of page) {
      if (event.contract !== contractId || event.topics[0] !== topic) throw new Error("Unexpected Options event in StellarExpert history.");
      updates.push(decodeUpdate(event.id, topic, xdr.ScVal.fromXDR(event.bodyXdr, "base64")));
    }
    if (page.length < 100) return updates;
    const cursor = page.at(-1)!.id;
    if (cursor === query.get("cursor")) throw new Error("StellarExpert Options history did not advance.");
    query.set("cursor", cursor);
  }
}

async function recentUpdates(server: ReturnType<typeof optionsRpc>, contractId: string, indexedThrough: number) {
  const filters = [{
    type: "contract" as const, contractIds: [contractId],
    topics: topics.map(topic => [xdr.ScVal.scvSymbol(topic).toXDR("base64")]),
  }];
  const health = await server.getHealth();
  const start = (oldestLedger: number) => Math.min(health.latestLedger, Math.max(indexedThrough, oldestLedger));
  let page = await server.getEvents({ filters, startLedger: start(health.oldestLedger), limit: 100 }).catch(async error => {
    if (!(error instanceof Error) || !error.message.includes("startLedger must be within the ledger range")) throw error;
    const fresh = await server.getHealth();
    return server.getEvents({ filters, startLedger: Math.min(fresh.latestLedger, Math.max(indexedThrough, fresh.oldestLedger)), limit: 100 });
  });
  const updates: Update[] = [];
  for (;;) {
    for (const event of page.events) {
      const topic = topics.find(value => value === scValToNative(event.topic[0]));
      if (topic && event.contractId?.contractId() === contractId && event.inSuccessfulContractCall) {
        updates.push(decodeUpdate(event.id, topic, event.value));
      }
    }
    const cursor = page.cursor;
    if (!cursor) throw new Error("Stellar RPC did not return an Options event cursor.");
    if (eventLedger(cursor) >= health.latestLedger && eventOrder(cursor)[1] === 4_294_967_295) return updates;
    page = await server.getEvents({ filters, cursor, limit: 100 });
    if (page.cursor === cursor) throw new Error("Stellar RPC Options event scan did not advance.");
  }
}

export function enabledOptionsSeries(updates: Update[], now: number): TestnetOptionsPair[] {
  const pairs = new Map<string, { pair: OptionsPair; enabled: boolean; expiries: Set<number> }>();
  const ordered = updates.map(update => ({ update, order: eventOrder(update.id) })).sort((a, b) =>
    a.order[0] === b.order[0] ? a.order[1] - b.order[1] : a.order[0] < b.order[0] ? -1 : 1);
  for (const { update: { base, quote, enabled, expiry } } of ordered) {
    const key = optionsPairId({ base, quote });
    let entry = pairs.get(key);
    if (!entry) pairs.set(key, entry = { pair: { base, quote }, enabled: false, expiries: new Set() });
    if (expiry === undefined) entry.enabled = enabled;
    else if (!enabled) entry.expiries.delete(expiry);
    else if (expiry > now) entry.expiries.add(expiry);
  }
  return Array.from(pairs.values()).filter(entry => entry.enabled).map(({ pair, expiries }) => ({
    ...pair, expiries: [...expiries].sort((a, b) => a - b),
  }));
}

async function discover(contractId: string) {
  const server = optionsRpc(network);
  // Anchor the RPC scan before paging history so updates arriving during discovery are included.
  const [[tip], now] = await Promise.all([
    archiveEvents(contractId, new URLSearchParams({ order: "desc", limit: "1" })),
    readOptionsLedgerTime(server),
    verifyOptionsNetwork(server, network),
  ]);
  const updates = await Promise.all([
    ...topics.map(topic => archiveUpdates(contractId, topic)),
    recentUpdates(server, contractId, tip ? eventLedger(tip.id) : 0),
  ]);
  const assets = new Map<string, ReturnType<typeof resolveSpotToken>>();
  function token(address: string) {
    let request = assets.get(address);
    if (!request) {
      request = resolveSpotToken(address, network, undefined, SPOT_TESTNET_CURATED_ASSETS);
      assets.set(address, request);
    }
    return request.catch(() => undefined);
  }
  const pairs = await Promise.all(enabledOptionsSeries(updates.flat(), now).map(async pair => {
    if (!await readOptionsSupport(server, network, contractId, pair)) return undefined;
    const [baseAsset, quoteAsset, supported] = await Promise.all([
      token(pair.base), token(pair.quote),
      Promise.all(pair.expiries.map(expiry => readOptionsSupport(server, network, contractId, pair, expiry))),
    ]);
    return { ...pair, baseAsset, quoteAsset, expiries: pair.expiries.filter((_, index) => supported[index]) };
  }));
  const preferred = optionsPairId(optionsAssets(network));
  return { contractId, now, pairs: pairs.filter(pair => pair !== undefined).sort((a, b) =>
    Number(optionsPairId(b) === preferred) - Number(optionsPairId(a) === preferred)) };
}

const pending = new Map<string, ReturnType<typeof discover>>();

export function discoverTestnetOptions(contractId: string) {
  let request = pending.get(contractId);
  if (!request) {
    request = discover(contractId).finally(() => pending.delete(contractId));
    pending.set(contractId, request);
  }
  return request;
}
