import {
  Account, Address, Asset, BASE_FEE, Contract, nativeToScVal, rpc,
  scValToNative, StrKey, Transaction, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS, type StellarNetworkId } from "./stellar-network";

const TOKEN_SCALE = BigInt(10_000_000);
const PRICE_SCALE = BigInt(100_000_000_000_000);
const MAX_AMOUNT = (BigInt(1) << BigInt(127)) - BigInt(1);
const TX_LIFETIME = 90;
export const OPTIONS_PAGE_SIZE = 30;

export type Side = "Buy" | "Sell";
export type Kind = "Call" | "Put";
export type OptionTerms = {
  expiry: number;
  kind: Kind;
  side: Side;
  amount: bigint;
  strike: bigint;
  premium: bigint;
};
export type LedgerOrder = OptionTerms & {
  id: number;
  trader: string;
  status: "Open" | "Matched" | "Cancelled";
  escrowed: bigint;
};
export type LedgerPosition = Omit<OptionTerms, "side"> & {
  id: number;
  buyer: string;
  seller: string;
  status: "Open" | "Settled";
  buyerPayout: bigint;
  sellerPayout: bigint;
  settlementPrice: bigint;
};
export type OptionsMarket = {
  now: number;
  paused: boolean;
  oracle: string;
  chainlink: boolean;
  canMatch: boolean;
  activePair: boolean;
  expiries: number[];
  orders: LedgerOrder[];
  positions: LedgerPosition[];
  hasMore: boolean;
};
export type OptionsDeployment = { contractId: string; expiries: number[] };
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

export function parseOptionsAmount(input: string, decimals: 7 | 14, label: string) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!match || (match[2]?.length ?? 0) > decimals || match[1].length > 39) {
    throw new Error(label + " must have at most " + decimals + " decimal places.");
  }
  const scale = decimals === 7 ? TOKEN_SCALE : PRICE_SCALE;
  const value = BigInt(match[1]) * scale + BigInt((match[2] ?? "").padEnd(decimals, "0"));
  if (value <= BigInt(0) || value > MAX_AMOUNT) throw new Error(label + " must be a positive amount in range.");
  return value;
}

export function formatOptionsAmount(value: bigint, decimals: 7 | 14 = 7) {
  const scale = decimals === 7 ? TOKEN_SCALE : PRICE_SCALE;
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : String(whole);
}

export function optionEscrow(terms: OptionTerms) {
  if (terms.side === "Buy") return { amount: terms.premium, asset: "USDC" };
  if (terms.kind === "Call") return { amount: terms.amount, asset: "XLM" };
  const product = terms.amount * terms.strike;
  if (product > MAX_AMOUNT) throw new Error("The size and strike exceed the contract's collateral limit.");
  return { amount: (product + PRICE_SCALE - BigInt(1)) / PRICE_SCALE, asset: "USDC" };
}

export function parseOptionsExpiry(input: string) {
  const normalized = input.trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(normalized)) return undefined;
  const value = Date.parse(normalized + "Z");
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 19) !== normalized) return undefined;
  return value / 1000;
}

export function compatibleOrders(first: LedgerOrder, second: LedgerOrder, now: number) {
  if (first.status !== "Open" || second.status !== "Open" || first.side === second.side
    || first.trader === second.trader || first.expiry <= now || first.expiry !== second.expiry
    || first.kind !== second.kind || first.amount !== second.amount || first.strike !== second.strike) return false;
  const [buy, sell] = first.side === "Buy" ? [first, second] : [second, first];
  return buy.premium >= sell.premium;
}

export function createOptionCall(
  contractId: string, network: StellarNetworkId, trader: string, terms: OptionTerms,
): OptionsCall {
  const { base, quote } = optionsAssets(network);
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

export function optionsRpc(network: StellarNetworkId) {
  return new rpc.Server(STELLAR_NETWORKS[network].sorobanRpcUrl, { timeout: 12_000 });
}

async function checkNetwork(server: rpc.Server, network: StellarNetworkId) {
  if ((await server.getNetwork()).passphrase !== STELLAR_NETWORKS[network].passphrase) {
    throw new Error("The Stellar RPC returned the wrong network.");
  }
}

async function instanceData(server: rpc.Server, contractId: string) {
  if (!StrKey.isValidContract(contractId)) throw new Error("The configured Options contract ID is invalid.");
  const key = optionsLedgerKey(contractId, xdr.ScVal.scvVoid(), true);
  const { entries } = await server.getLedgerEntries(key);
  const data = entries[0]?.val;
  const value = data?.type === "contractData" ? data.contractData.val : undefined;
  const instance = value?.type === "scvContractInstance" ? value.instance : undefined;
  if (!instance) throw new Error("The contract could not be found on this Stellar network.");
  return new Map((instance.storage ?? []).map(entry => [entry.key.toXDR("base64"), scValToNative(entry.val)]));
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
  };
}

function positionOf(record: Raw): LedgerPosition {
  return {
    ...termsOf(record), id: requireNumber(record.id),
    buyer: optionAddress(record.buyer), seller: optionAddress(record.seller),
    status: optionTag(record.status, ["Open", "Settled"]),
    buyerPayout: requireInteger(record.buyer_payout), sellerPayout: requireInteger(record.seller_payout),
    settlementPrice: requireInteger(record.settlement_price),
  };
}

async function getValues(server: rpc.Server, keys: xdr.LedgerKey[]) {
  const values = new Map<string, unknown>();
  for (let start = 0; start < keys.length; start += 60) {
    const { entries } = await server.getLedgerEntries(...keys.slice(start, start + 60));
    for (const entry of entries) {
      if (entry.val.type !== "contractData") continue;
      const value = entry.val.contractData.val;
      values.set(entry.key.toXDR("base64"), scValToNative(value));
    }
  }
  return keys.map(key => values.get(key.toXDR("base64")));
}

function seriesKey(contractId: string, assets: ReturnType<typeof optionsAssets>, expiry: number) {
  return optionsLedgerKey(contractId, contractEnum("Expiry", address(assets.base), address(assets.quote), u64(expiry)));
}

export async function discoverOptionsExpiries(server: rpc.Server, contractId: string, network: StellarNetworkId) {
  const assets = optionsAssets(network);
  const { oldestLedger, latestLedger } = await server.getHealth();
  const filters = [{ type: "contract" as const, contractIds: [contractId], topics: [[symbol("expiry_updated").toXDR("base64")]] }];
  let cursor: string | undefined;
  const expiries = new Set<number>();
  for (let page = 0; page < 4; page++) {
    const response: rpc.Api.GetEventsResponse = await server.getEvents(cursor
      ? { filters, cursor, limit: 100 }
      : { filters, startLedger: Math.max(oldestLedger, latestLedger - 10_000), limit: 100 });
    for (const event of response.events) {
      const data = scValToNative(event.value) as Raw;
      if (isPair(data, assets) && data.enabled === true) expiries.add(requireNumber(data.expiry));
    }
    if (response.events.length < 100 || !response.cursor || cursor === response.cursor) break;
    cursor = response.cursor;
  }
  return [...expiries];
}

export async function readOptionsMarket(
  server: rpc.Server, network: StellarNetworkId, deployment: OptionsDeployment, account?: string, depth = OPTIONS_PAGE_SIZE,
): Promise<OptionsMarket> {
  const { contractId } = deployment;
  const [data, latest] = await Promise.all([
    instanceData(server, contractId),
    // Read the close time without decoding the protocol-versioned ledger header.
    server._getLatestLedger(),
    checkNetwork(server, network),
  ]);
  const settings = optionInstanceValue(data, "Config") as Raw | undefined;
  if (!settings || typeof settings.paused !== "boolean" || typeof settings.oracle !== "string" || !StrKey.isValidContract(settings.oracle)) {
    throw new Error("This contract does not expose the current Lumix Options interface.");
  }
  const assets = optionsAssets(network);
  const now = requireNumber(latest.closeTime);
  const orderCount = requireNumber(optionInstanceValue(data, "NextOrder") ?? 0);
  const positionCount = requireNumber(optionInstanceValue(data, "NextPosition") ?? 0);
  const recordKeys = (tag: string, count: number) => Array.from({ length: Math.min(count, depth) },
    (_, i) => optionsLedgerKey(contractId, contractEnum(tag, u32(count - i))));
  const orderKeys = recordKeys("Order", orderCount);
  const positionKeys = recordKeys("Position", positionCount);
  const [records, [pairEnabled]] = await Promise.all([
    getValues(server, [...orderKeys, ...positionKeys]),
    getValues(server, [optionsLedgerKey(contractId, contractEnum("Pair", address(assets.base), address(assets.quote)))]),
  ]);
  const orders = (records.slice(0, orderKeys.length) as (Raw | undefined)[]).filter((entry): entry is Raw => isPair(entry, assets)).map(orderOf);
  const positions = (records.slice(orderKeys.length) as (Raw | undefined)[]).filter((entry): entry is Raw => isPair(entry, assets)).map(positionOf);
  const candidates = [...new Set([...deployment.expiries, ...orders.map(order => order.expiry)])].filter(expiry => expiry > now);
  const supported = await getValues(server, candidates.map(expiry => seriesKey(contractId, assets, expiry)));
  return {
    now, oracle: settings.oracle, paused: settings.paused, activePair: pairEnabled === true,
    chainlink: optionInstanceValue(data, "ChainlinkEnabled") === true,
    canMatch: Boolean(account && (settings.admin === account || optionInstanceValue(data, "Keeper", address(account)) === true)),
    expiries: candidates.filter((_, i) => supported[i] === true).sort((a, b) => a - b),
    orders, positions, hasMore: orderCount > depth || positionCount > depth,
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

export async function readOptionsReferencePrice(server: rpc.Server, network: StellarNetworkId, market: OptionsMarket) {
  if (!market.chainlink) return undefined;
  const assets = optionsAssets(network);
  const prices = await Promise.all([assets.base, assets.quote].map(async asset => {
    const observation = await simulateView(server, network, { contractId: market.oracle, method: "chainlink_latest", args: [address(asset)] }) as Raw;
    return requireInteger(observation.price);
  }));
  if (prices.some(price => price <= BigInt(0))) return undefined;
  return prices[0] * PRICE_SCALE / prices[1];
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

export async function optionsSettlementCalls(
  server: rpc.Server, network: StellarNetworkId, deployment: OptionsDeployment, market: OptionsMarket, position: LedgerPosition,
): Promise<OptionsCall[]> {
  if (position.status !== "Open" || position.expiry > market.now) throw new Error("The position is not ready to settle.");
  const settle = { contractId: deployment.contractId, method: "settle", args: [u32(position.id)] };
  if (!market.chainlink) return [settle];
  const oracle = market.oracle;
  const { base, quote } = optionsAssets(network);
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
    if (result?.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash };
    if (result?.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error("The transaction was included on Stellar but failed.");
    if (Date.now() > expiresAt + 5_000) {
      throw new Error("Confirmation was unavailable. Check this transaction on Stellar before retrying.");
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
}
