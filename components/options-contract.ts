import {
  Account, Address, Asset, BASE_FEE, Contract, nativeToScVal, rpc,
  scValToNative, StrKey, Transaction, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS, type StellarNetworkId } from "./stellar-network";

import { OPTIONS_PAGE_SIZE, PRICE_SCALE, type LedgerOrder, type LedgerPosition,
  type OptionTerms, type OptionsDeployment, type OptionsMarket, type OptionsPair, type TestnetOptionsPair } from "./options-model";

const TX_LIFETIME = 90;
export type OptionsCall = { contractId: string; method: string; args: xdr.ScVal[] };
type Round = { id: bigint; timestamp: number };
type Raw = Record<string, unknown>;

const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const u32 = (value: number) => xdr.ScVal.scvU32(value);
const u64 = (value: number | bigint) => xdr.ScVal.scvU64(xdr.Uint64.fromString(String(value)));
const symbol = (value: string) => xdr.ScVal.scvSymbol(value);
const address = (value: string) => Address.fromString(value).toScVal();
const contractEnum = (tag: string, ...fields: xdr.ScVal[]) => xdr.ScVal.scvVec([symbol(tag), ...fields]);

export function optionsAssets(network: StellarNetworkId) {
  const { passphrase, usdcIssuer } = STELLAR_NETWORKS[network];
  return {
    base: Asset.native().contractId(passphrase),
    quote: new Asset("USDC", usdcIssuer).contractId(passphrase),
  };
}

export function createOptionCall(
  contractId: string, network: StellarNetworkId, trader: string, terms: OptionTerms,
  { base, quote }: OptionsPair = optionsAssets(network),
): OptionsCall {
  const request = {
    amount: i128(terms.amount), base: address(base), expiry: u64(terms.expiry),
    kind: contractEnum(terms.kind), premium: i128(terms.premium), quote: address(quote),
    side: contractEnum(terms.side), strike: i128(terms.strike),
  };
  // A Soroban struct is a map sorted by its field symbols.
  const encoded = xdr.ScVal.scvMap(Object.entries(request).map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val })));
  return { contractId, method: "create_order", args: [address(trader), encoded] };
}

export function cancelOptionCall(contractId: string, trader: string, orderId: number): OptionsCall {
  return { contractId, method: "cancel_order", args: [address(trader), u32(orderId)] };
}

export function matchOptionsCall(contractId: string, keeper: string, firstId: number, secondId: number): OptionsCall {
  return { contractId, method: "match_orders", args: [address(keeper), u32(firstId), u32(secondId)] };
}

export function optionsLedgerKey(contractId: string, key: xdr.ScVal, instance = false) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contractId).toScAddress(),
    key: instance ? xdr.ScVal.scvLedgerKeyContractInstance() : key,
    durability: xdr.ContractDataDurability.persistent,
  }));
}

const servers = new Map<StellarNetworkId, rpc.Server>();
const pendingReads = new WeakMap<rpc.Server, Map<string, Promise<unknown>>>();
const verifiedServers = new WeakSet<rpc.Server>();

export function optionsRpc(network: StellarNetworkId) {
  let server = servers.get(network);
  if (!server) {
    server = new rpc.Server(STELLAR_NETWORKS[network].sorobanRpcUrl, { timeout: 12_000 });
    servers.set(network, server);
  }
  return server;
}

function shareRead<T>(server: rpc.Server, key: string, read: () => Promise<T>): Promise<T> {
  let reads = pendingReads.get(server);
  if (!reads) pendingReads.set(server, reads = new Map());
  const pending = reads.get(key);
  if (pending) return pending as Promise<T>;
  const request = read().finally(() => reads.delete(key));
  reads.set(key, request);
  return request;
}

function readEntries(server: rpc.Server, keys: xdr.LedgerKey[]) {
  const key = keys.map(value => value.toXDR("base64")).join(",");
  return shareRead(server, "entries:" + key, () => server.getLedgerEntries(...keys));
}

function readOptionsHealth(server: rpc.Server) {
  return shareRead(server, "health", () => server.getHealth() as Promise<rpc.Api.GetHealthResponse & { latestLedgerCloseTime?: string }>);
}

export async function readOptionsLedgerTime(server: rpc.Server) {
  const { latestLedgerCloseTime } = await readOptionsHealth(server);
  // Older providers omit close time from getHealth.
  return requireNumber(latestLedgerCloseTime ?? await shareRead(server, "latest", async () => (await server._getLatestLedger()).closeTime));
}

async function checkNetwork(server: rpc.Server, network: StellarNetworkId) {
  if ((await server.getNetwork()).passphrase !== STELLAR_NETWORKS[network].passphrase) {
    throw new Error("The Stellar RPC returned the wrong network.");
  }
}

function instanceKey(contractId: string) {
  if (!StrKey.isValidContract(contractId)) throw new Error("The configured Options contract ID is invalid.");
  return optionsLedgerKey(contractId, xdr.ScVal.scvVoid(), true);
}

function decodeInstance(value?: xdr.ScVal) {
  const instance = value?.type === "scvContractInstance" ? value.instance : undefined;
  if (!instance) throw new Error("The contract could not be found on this Stellar network.");
  return instance.storage ?? [];
}

async function instanceData(server: rpc.Server, contractId: string) {
  const { entries } = await readEntries(server, [instanceKey(contractId)]);
  const value = entries[0]?.val;
  return new Map(decodeInstance(value?.type === "contractData" ? value.contractData.val : undefined)
    .map(entry => [entry.key.toXDR("base64"), scValToNative(entry.val)]));
}

function optionInstanceValue(data: Awaited<ReturnType<typeof instanceData>>, tag: string, ...fields: xdr.ScVal[]) {
  return data.get(contractEnum(tag, ...fields).toXDR("base64"));
}

function requireNumber(value: unknown) {
  if (typeof value !== "number" && typeof value !== "bigint" && typeof value !== "string") throw new Error("Invalid numeric value returned by Stellar.");
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error("Numeric value returned by Stellar is out of range.");
  return result;
}

function requireInteger(value: unknown) {
  if (typeof value !== "bigint" || value < BigInt(0)) throw new Error("Invalid option amount returned by Stellar.");
  return value;
}

function optionTag<T extends string>(value: unknown, tags: readonly T[]): T {
  const tag = Array.isArray(value) ? value[0] : undefined;
  if (!tags.includes(tag)) throw new Error("Invalid option state returned by Stellar.");
  return tag;
}

function optionAddress(value: unknown) {
  if (typeof value !== "string" || (!StrKey.isValidEd25519PublicKey(value) && !StrKey.isValidContract(value))) {
    throw new Error("Invalid address returned by Stellar.");
  }
  return value;
}

function isPair(record: Raw | undefined, assets: ReturnType<typeof optionsAssets>) {
  return record?.base === assets.base && record.quote === assets.quote;
}

function termsOf(record: Raw) {
  return {
    expiry: requireNumber(record.expiry),
    kind: optionTag(record.kind, ["Call", "Put"]),
    amount: requireInteger(record.amount),
    strike: requireInteger(record.strike),
    premium: requireInteger(record.premium),
  };
}

function orderOf(record: Raw): LedgerOrder {
  return {
    ...termsOf(record), id: requireNumber(record.id), trader: optionAddress(record.trader),
    side: optionTag(record.side, ["Buy", "Sell"]), status: optionTag(record.status, ["Open", "Matched", "Cancelled"]),
    escrowed: requireInteger(record.escrowed),
    positionId: record.position_id == null ? undefined : requireNumber(record.position_id),
  };
}

export async function readOptionsOrder(server: rpc.Server, contractId: string, pair: OptionsPair, id: number) {
  const [record] = await getValues(server, [optionsLedgerKey(contractId, contractEnum("Order", u32(id)))]);
  const order = record as Raw | undefined;
  return order && isPair(order, pair) ? orderOf(order) : undefined;
}

function positionOf(record: Raw, matchLedger?: number): LedgerPosition {
  return {
    ...termsOf(record), id: requireNumber(record.id),
    collateral: requireInteger(record.collateral), matchLedger,
    buyer: optionAddress(record.buyer), seller: optionAddress(record.seller),
    status: optionTag(record.status, ["Open", "Settled"]),
    buyerPayout: requireInteger(record.buyer_payout), sellerPayout: requireInteger(record.seller_payout),
    settlementPrice: requireInteger(record.settlement_price),
  };
}

async function getValues(server: rpc.Server, keys: xdr.LedgerKey[], signal?: AbortSignal, modified?: Map<string, number>) {
  const values = new Map<string, unknown>();
  for (let start = 0; start < keys.length; start += 60) {
    signal?.throwIfAborted();
    const { entries } = await readEntries(server, keys.slice(start, start + 60));
    for (const entry of entries) {
      if (entry.val.type !== "contractData") continue;
      const value = entry.val.contractData.val;
      const key = entry.key.toXDR("base64");
      if (entry.lastModifiedLedgerSeq !== undefined) modified?.set(key, entry.lastModifiedLedgerSeq);
      values.set(key, scValToNative(value));
    }
  }
  return keys.map(key => values.get(key.toXDR("base64")));
}

function seriesKey(contractId: string, assets: ReturnType<typeof optionsAssets>, expiry: number) {
  return optionsLedgerKey(contractId, contractEnum("Expiry", address(assets.base), address(assets.quote), u64(expiry)));
}

export function discoverOptionsExpiries(server: rpc.Server, contractId: string, network: StellarNetworkId, afterLedger = 0) {
  return shareRead(server, `expiry-events:${contractId}:${afterLedger}`, () => readExpiryEvents(server, contractId, network, afterLedger));
}

async function readExpiryEvents(server: rpc.Server, contractId: string, network: StellarNetworkId, afterLedger: number) {
  const assets = optionsAssets(network);
  const { oldestLedger, latestLedger } = await readOptionsHealth(server);
  if (afterLedger >= latestLedger) return { expiries: [], lastLedger: afterLedger };
  const filters = [{ type: "contract" as const, contractIds: [contractId], topics: [[symbol("expiry_updated").toXDR("base64")]] }];
  const request = { filters, startLedger: Math.max(oldestLedger, afterLedger + 1), limit: 100 };
  let response = await server.getEvents(request).catch(async (error: unknown) => {
    // The rolling retention window can advance between getHealth and getEvents.
    const message = (error as { message?: unknown } | null)?.message;
    if (typeof message !== "string" || !message.includes("startLedger must be within the ledger range")) throw error;
    const health = await readOptionsHealth(server);
    return server.getEvents({ ...request, startLedger: Math.max(Math.min(health.oldestLedger + 2, health.latestLedger), request.startLedger) });
  });
  const expiries = new Set<number>();
  for (;;) {
    for (const event of response.events) {
      const data = scValToNative(event.value) as Raw;
      if (isPair(data, assets) && data.enabled === true) expiries.add(requireNumber(data.expiry));
    }
    const cursor = response.cursor;
    if (!cursor) break;
    // RPC encodes the ledger in the high 32 bits of the cursor's TOID.
    // Even an empty page can leave ledgers to scan.
    const [toid, eventIndex] = cursor.split("-");
    if (/^\d+$/.test(toid) && Number(BigInt(toid) >> BigInt(32)) >= latestLedger && eventIndex === "4294967295") break;
    response = await server.getEvents({ filters, cursor, limit: 100 });
    if (response.cursor === cursor) break;
  }
  return { expiries: [...expiries], lastLedger: latestLedger };
}

export async function readOptionsMarketConfig(server: rpc.Server, network: StellarNetworkId, contractId: string,
  assets: OptionsPair = optionsAssets(network),
) {
  const instance = instanceKey(contractId);
  const pair = optionsLedgerKey(contractId, contractEnum("Pair", address(assets.base), address(assets.quote)));
  const [{ entries }] = await Promise.all([
    readEntries(server, [instance, pair]),
    verifyOptionsNetwork(server, network),
  ]);
  const find = (key: xdr.LedgerKey) => {
    const value = entries.find(entry => entry.key.toXDR("base64") === key.toXDR("base64"))?.val;
    return value?.type === "contractData" ? value.contractData.val : undefined;
  };
  const storage = decodeInstance(find(instance));
  const data = new Map(storage.map(entry => [entry.key.toXDR("base64"), scValToNative(entry.val)]));
  const settings = optionInstanceValue(data, "Config") as Raw | undefined;
  if (!settings || typeof settings.paused !== "boolean" || typeof settings.oracle !== "string" || !StrKey.isValidContract(settings.oracle)) {
    throw new Error("This contract does not expose the current Lumix Options interface.");
  }
  const matchers = typeof settings.admin === "string" ? [settings.admin] : [];
  for (const entry of storage) {
    if (entry.val.type !== "scvBool" || !entry.val.b) continue;
    const key = scValToNative(entry.key);
    if (Array.isArray(key) && key[0] === "Keeper" && typeof key[1] === "string") matchers.push(key[1]);
  }
  const pairValue = find(pair);
  return {
    oracle: settings.oracle, paused: settings.paused, activePair: pairValue?.type === "scvBool" && pairValue.b,
    chainlink: optionInstanceValue(data, "ChainlinkEnabled") === true, matchers,
    orderCount: requireNumber(optionInstanceValue(data, "NextOrder") ?? 0),
    positionCount: requireNumber(optionInstanceValue(data, "NextPosition") ?? 0),
  };
}

export async function readOptionsMarket(
  server: rpc.Server, network: StellarNetworkId, deployment: OptionsDeployment,
  config: ReturnType<typeof readOptionsMarketConfig>, discovery: Promise<number[]>, depth = OPTIONS_PAGE_SIZE, signal?: AbortSignal,
  selection?: TestnetOptionsPair, previousOrders: LedgerOrder[] = [],
): Promise<OptionsMarket> {
  const { contractId } = deployment;
  const [{ orderCount, positionCount, ...settings }, now, discovered] = await Promise.all([
    config, readOptionsLedgerTime(server), discovery,
  ]);
  const assets = selection ?? optionsAssets(network);
  const candidates = selection ? [] : [...new Set([...deployment.expiries, ...discovered])].filter(expiry => expiry > now);
  const recordKeys = (tag: string, count: number) => Array.from({ length: Math.min(count, depth) },
    (_, i) => optionsLedgerKey(contractId, contractEnum(tag, u32(count - i))));
  // A resting order can outlive any number of history pages. Recheck every open
  // order, but reuse terminal records from this pair's previous snapshot.
  const closed = previousOrders.filter(order => order.status !== "Open" && order.id <= orderCount);
  const closedIds = new Set(closed.map(order => order.id));
  const orderKeys = [];
  const oldest = selection ? 1 : Math.max(1, orderCount - depth + 1);
  for (let id = orderCount; id >= oldest; id--) {
    if (!closedIds.has(id)) orderKeys.push(optionsLedgerKey(contractId, contractEnum("Order", u32(id))));
  }
  const positionKeys = recordKeys("Position", positionCount);
  const recordCount = orderKeys.length + positionKeys.length;
  const modified = new Map<string, number>();
  const records = await getValues(server, [
    ...orderKeys, ...positionKeys, ...candidates.map(expiry => seriesKey(contractId, assets, expiry)),
  ], signal, modified);
  const orders = (records.slice(0, orderKeys.length) as (Raw | undefined)[]).filter((entry): entry is Raw => isPair(entry, assets)).map(orderOf);
  if (closed.length) orders.push(...closed);
  orders.sort((a, b) => b.id - a.id);
  const positions = positionKeys.flatMap((key, index) => {
    const entry = records[orderKeys.length + index] as Raw | undefined;
    if (!entry || !isPair(entry, assets)) return [];
    // Open positions are written once at match. Settlement overwrites that ledger.
    return [positionOf(entry, modified.get(key.toXDR("base64")))];
  });
  const fromOrders = selection ? [] :
    [...new Set(orders.map(order => order.expiry))].filter(expiry => expiry > now && !candidates.includes(expiry));
  const supported = await getValues(server, fromOrders.map(expiry => seriesKey(contractId, assets, expiry)), signal);
  return {
    ...settings, now,
    expiries: selection ? selection.expiries.filter(expiry => expiry > now) : [...candidates.filter((_, i) => records[recordCount + i] === true),
      ...fromOrders.filter((_, i) => supported[i] === true)].sort((a, b) => a - b),
    orders, positions, hasMore: (!selection && orderCount > depth) || positionCount > depth,
  };
}

export async function isOptionsExpiryEnabled(server: rpc.Server, deployment: OptionsDeployment, network: StellarNetworkId, expiry: number) {
  const [enabled] = await getValues(server, [seriesKey(deployment.contractId, optionsAssets(network), expiry)]);
  return enabled === true;
}

function makeTransaction(
  source: Account, network: StellarNetworkId, call: OptionsCall,
) {
  return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: STELLAR_NETWORKS[network].passphrase })
    .addOperation(new Contract(call.contractId).call(call.method, ...call.args)).setTimeout(TX_LIFETIME).build();
}

async function simulateView(server: rpc.Server, network: StellarNetworkId, call: OptionsCall) {
  const source = new Account(STELLAR_NETWORKS[network].usdcIssuer, "0");
  const result = await server.simulateTransaction(makeTransaction(source, network, call));
  if (!rpc.Api.isSimulationSuccess(result) || !result.result) {
    if (rpc.Api.isSimulationError(result)) throw new Error(result.error);
    throw new Error("Stellar could not read the contract.");
  }
  return scValToNative(result.result.retval);
}

export function verifyOptionsNetwork(server: rpc.Server, network: StellarNetworkId) {
  return shareRead(server, "network:" + network, async () => {
    if (verifiedServers.has(server)) return;
    await checkNetwork(server, network);
    verifiedServers.add(server);
  });
}

export async function readOptionsSupport(server: rpc.Server, network: StellarNetworkId, contractId: string,
  { base, quote }: OptionsPair, expiry?: number,
) {
  const method = expiry === undefined ? "is_pair_supported" : "is_expiry_supported";
  const args = [address(base), address(quote)];
  if (expiry !== undefined) args.push(u64(expiry));
  const result = await shareRead(server, `${contractId}:${method}:${base}:${quote}:${expiry ?? ""}`,
    () => simulateView(server, network, { contractId, method, args }));
  if (typeof result !== "boolean") throw new Error(`Invalid ${method} result from Stellar.`);
  return result;
}

export function readPositionMatch(server: rpc.Server, contractId: string, id: number, ledger: number) {
  return shareRead(server, `match:${contractId}:${id}:${ledger}`, async () => {
    const page = await server.getEvents({
      startLedger: ledger, endLedger: ledger + 1,
      filters: [{ type: "contract", contractIds: [contractId], topics: [[symbol("orders_matched").toXDR("base64")]] }],
      limit: 100,
    });
    return page.events.find(event => event.inSuccessfulContractCall !== false && event.contractId?.contractId() === contractId &&
      scValToNative(event.topic[0]) === "orders_matched" && scValToNative(event.value)?.position_id === id)?.txHash;
  });
}

export function readOptionsReferencePrice(server: rpc.Server, network: StellarNetworkId, market: Pick<OptionsMarket, "chainlink" | "oracle">,
  assets: OptionsPair = optionsAssets(network),
) {
  return shareRead(server, `chainlink:${market.oracle}:${assets.base}:${assets.quote}`, () => readChainlinkPrice(server, network, market, assets));
}

async function readChainlinkPrice(server: rpc.Server, network: StellarNetworkId, market: Pick<OptionsMarket, "chainlink" | "oracle">, assets: OptionsPair) {
  if (!market.chainlink) return undefined;
  const [config, ...prices] = await Promise.all([
    instanceData(server, market.oracle).then(data => optionInstanceValue(data, "Config") as Raw).catch(() => undefined),
    ...[assets.base, assets.quote].map(async asset => {
      const observation = await simulateView(server, network, { contractId: market.oracle, method: "chainlink_latest", args: [address(asset)] }) as Raw;
      return { price: requireInteger(observation.price), time: requireNumber(observation.timestamp) };
    }),
  ]);
  if (prices.some(({ price }) => price <= BigInt(0))) return undefined;
  const maxAge = config?.on_hours === false ? config.off_hours_max_age : config?.max_age;
  return {
    value: prices[0].price * PRICE_SCALE / prices[1].price,
    oldest: Math.min(prices[0].time, prices[1].time), newest: Math.max(prices[0].time, prices[1].time),
    maxAge: config?.paused === false && maxAge !== undefined ? requireNumber(maxAge) : 0,
  };
}

export async function findOptionsExpiryRound(
  latest: Round, expiry: number, readRound: (id: bigint) => Promise<Round | undefined>,
) {
  if (latest.timestamp <= expiry) throw new Error("Waiting for Chainlink to publish a round after expiry.");
  let low = BigInt(1);
  let high = latest.id - BigInt(1);
  let after = latest;
  let cutoff: Round | undefined;
  while (low <= high) {
    const id = (low + high) / BigInt(2);
    const round = await readRound(id);
    if (round && round.id !== id) throw new Error("Chainlink returned a different round ID.");
    if (!round || round.timestamp <= expiry) {
      if (round) cutoff = round;
      low = id + BigInt(1);
    } else {
      after = round;
      high = id - BigInt(1);
    }
  }
  if (!cutoff || after.id !== cutoff.id + BigInt(1)) throw new Error("Chainlink no longer has the consecutive rounds needed for this expiry.");
  return cutoff.id;
}

// With no captures to submit, verify that the exact expiry price is readable.
// Otherwise the round search below verifies both captures can be prepared.
export async function checkOptionsSettlement(
  server: rpc.Server, deployment: OptionsDeployment, market: OptionsMarket, position: LedgerPosition, pair: OptionsPair,
) {
  const calls = await optionsSettlementCalls(server, "testnet", deployment, market, position, pair);
  if (calls.length > 1) return;
  const price = await simulateView(server, "testnet", {
    contractId: deployment.contractId, method: "get_settlement",
    args: [address(pair.base), address(pair.quote), u64(position.expiry)],
  });
  if (!requireInteger(price)) throw new Error("Missing expiry price.");
}

export async function optionsSettlementCalls(
  server: rpc.Server, network: StellarNetworkId, deployment: OptionsDeployment, market: OptionsMarket, position: LedgerPosition,
  { base, quote }: OptionsPair = optionsAssets(network),
): Promise<OptionsCall[]> {
  if (position.status !== "Open" || position.expiry > market.now) throw new Error("The position is not ready to settle.");
  const settle = { contractId: deployment.contractId, method: "settle", args: [u32(position.id)] };
  if (!market.chainlink) return [settle];
  const oracle = market.oracle;
  const assets = [base, quote];
  const captures = await getValues(server, assets.map(asset => optionsLedgerKey(oracle, contractEnum("ChainlinkAt", address(asset), u64(position.expiry)))));
  if (captures.every(value => value !== undefined)) return [settle];
  const oracleData = await instanceData(server, oracle);
  const proxy = optionAddress(optionInstanceValue(oracleData, "ChainlinkProxy"));
  const feeds = await getValues(server, assets.map(asset => optionsLedgerKey(oracle, contractEnum("ChainlinkFeed", address(asset)))));
  const calls = await Promise.all(assets.map(async (asset, i): Promise<OptionsCall | undefined> => {
    if (captures[i] !== undefined) return undefined;
    const feed = (feeds[i] as Raw | undefined)?.data_id;
    if (!(feed instanceof Uint8Array) || feed.length !== 32) throw new Error("The oracle is missing a Chainlink feed binding.");
    const feedId = xdr.ScVal.scvBytes(feed);
    async function round(id?: bigint) {
      const args = id === undefined ? [feedId, u32(18)] : [feedId, u64(id), u32(18)];
      const result = await simulateView(server, network, { contractId: proxy, method: id === undefined ? "latest_round" : "get_round", args }) as Raw;
      return { id: requireInteger(result.round_id), timestamp: requireNumber(result.timestamp) };
    }
    const id = await findOptionsExpiryRound(await round(), position.expiry, async id => {
      try { return await round(id); }
      catch (error) {
        if (error instanceof Error && /Contract, #50\b/.test(error.message)) return undefined;
        throw error;
      }
    });
    return { contractId: oracle, method: "capture_chainlink_at", args: [address(asset), u64(position.expiry), u64(id)] };
  }));
  return [...calls.filter((call): call is OptionsCall => Boolean(call)), settle];
}

function transactionHash(transaction: Transaction) {
  return Array.from(transaction.hash(), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function inspectSignedOptionsTransaction(unsigned: Transaction, signedXdr: string, network: StellarNetworkId) {
  const transaction = TransactionBuilder.fromXDR(signedXdr, STELLAR_NETWORKS[network].passphrase);
  if (!(transaction instanceof Transaction) || transactionHash(transaction) !== transactionHash(unsigned) || transaction.signatures.length === 0) {
    throw new Error("The wallet returned a different or unsigned transaction.");
  }
  return transaction;
}

export async function submitOptionsCall(
  server: rpc.Server, network: StellarNetworkId, source: string, call: OptionsCall,
  sign: (xdr: string, network: StellarNetworkId) => Promise<string>,
  onSubmitted: (hash: string) => void = () => undefined,
  assertSession: () => void = () => undefined,
  onPrepared: (fee: bigint) => void = () => undefined,
) {
  await checkNetwork(server, network);
  const transaction = makeTransaction(await server.getAccount(source), network, call);
  const simulation = await server.simulateTransaction(transaction);
  if (!rpc.Api.isSimulationSuccess(simulation) || rpc.Api.isSimulationRestore(simulation)) {
    const reason = rpc.Api.isSimulationError(simulation) ? simulation.error : "Ledger state needs restoration.";
    throw new Error("Stellar could not prepare this action. " + reason);
  }
  const prepared = rpc.assembleTransaction(transaction, simulation).build();
  const fee = BigInt(prepared.fee);
  if (fee <= BigInt(0)) throw new Error("Stellar returned an invalid transaction fee.");
  assertSession();
  onPrepared(fee);
  const signed = inspectSignedOptionsTransaction(prepared, await sign(prepared.toXDR(), network), network);
  assertSession();
  const hash = transactionHash(signed);
  const expiresAt = Number(signed.timeBounds?.maxTime) * 1000;
  if (!expiresAt || Date.now() >= expiresAt) throw new Error("This transaction expired before submission. Review it again.");
  let submission: rpc.Api.SendTransactionResponse | undefined;
  try { submission = await server.sendTransaction(signed); }
  catch { /* The RPC can lose the response after receiving the transaction. */ }
  if (submission?.status === "ERROR" || submission?.status === "TRY_AGAIN_LATER") {
    throw new Error("Stellar rejected the submission. Review the order and try again.");
  }
  onSubmitted(hash);
  while (true) {
    // Confirmation only needs status, independent of the ledger-meta XDR version.
    const result = await server._getTransaction(hash).catch(() => undefined);
    if (result?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      let id: number | undefined;
      if (result.resultMetaXdr && (call.method === "create_order" || call.method === "match_orders")) {
        try {
          const meta = xdr.TransactionMeta.fromXDR(result.resultMetaXdr, "base64");
          if (meta.type === "v3" || meta.type === "v4") {
            const value = meta.value.sorobanMeta?.returnValue;
            if (value?.type === "scvU32") id = value.u32;
          }
        } catch { /* The confirmation is valid even if the RPC metadata cannot be decoded. */ }
      }
      return { hash, id };
    }
    if (result?.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error("The transaction was included on Stellar but failed.");
    if (Date.now() > expiresAt + 5_000) {
      throw new Error("Confirmation was unavailable. Check this transaction on Stellar before retrying.");
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
}
