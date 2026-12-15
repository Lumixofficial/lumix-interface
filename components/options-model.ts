import type { SpotAsset } from "./spot-utils";
import { formatOptionsFixedUnits } from "./financial-format";

export const PRICE_SCALE = BigInt(100_000_000_000_000);
const MAX_AMOUNT = (BigInt(1) << BigInt(127)) - BigInt(1);
export const OPTIONS_PAGE_SIZE = 30;
export const CUSTOM_OPTIONS_EXPIRY = "custom";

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
  positionId?: number;
};
export type LedgerPosition = Omit<OptionTerms, "side"> & {
  id: number;
  buyer: string;
  seller: string;
  status: "Open" | "Settled";
  collateral: bigint;
  matchLedger?: number;
  buyerPayout: bigint;
  sellerPayout: bigint;
  settlementPrice: bigint;
};
export type OptionsMarket = {
  now: number;
  paused: boolean;
  oracle: string;
  chainlink: boolean;
  matchers: string[];
  activePair: boolean;
  expiries: number[];
  orders: LedgerOrder[];
  positions: LedgerPosition[];
  hasMore: boolean;
};
export type OptionsDeployment = { contractId: string; expiries: number[] };
export type OptionsPair = { base: string; quote: string };
export type TestnetOptionsPair = OptionsPair & {
  expiries: number[];
  baseAsset?: SpotAsset;
  quoteAsset?: SpotAsset;
};

export function optionsPairId({ base, quote }: OptionsPair) {
  return `${base}:${quote}`;
}

export function parseOptionsAmount(input: string, decimals: number, label: string) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!match || (match[2]?.length ?? 0) > decimals || match[1].length > 39) {
    throw new Error(label + " must have at most " + decimals + " decimal places.");
  }
  const scale = BigInt(10) ** BigInt(decimals);
  const value = BigInt(match[1]) * scale + BigInt((match[2] ?? "").padEnd(decimals, "0"));
  if (value <= BigInt(0) || value > MAX_AMOUNT) throw new Error(label + " must be a positive amount in range.");
  return value;
}

export function formatOptionsAmount(value: bigint, decimals = 7) {
  const scale = BigInt(10) ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : String(whole);
}

export const OPTIONS_STRIKE_DECIMALS = 4;

export function formatOptionsAmountDisplay(value: bigint, decimals = 7) {
  return formatOptionsFixedUnits(value, decimals, 4);
}

export function optionEscrow(terms: OptionTerms) {
  if (terms.side === "Buy") return { amount: terms.premium, asset: "USDC" };
  if (terms.kind === "Call") return { amount: terms.amount, asset: "XLM" };
  const product = terms.amount * terms.strike;
  if (product > MAX_AMOUNT) throw new Error("The size and strike exceed the contract's collateral limit.");
  return { amount: (product + PRICE_SCALE - BigInt(1)) / PRICE_SCALE, asset: "USDC" };
}

export type OptionsIndex = { value: bigint; oldest: number; newest: number; maxAge: number };

// A historical observation can price a hypothetical expiry, never a settlement.
export function optionsDisplayPrice(index: OptionsIndex | undefined, now: number) {
  if (!index || index.value <= 0 || !Number.isSafeInteger(index.oldest) || !Number.isSafeInteger(index.newest) ||
      index.oldest <= 0 || index.oldest > index.newest || index.newest > now || index.newest > 8.64e12) return;
  return {
    value: index.value,
    indicative: !(index.maxAge > 0 && now - index.oldest <= index.maxAge),
    updated: index.oldest,
  };
}

export function freshOptionsIndex(index: OptionsIndex | undefined, now: number) {
  const price = optionsDisplayPrice(index, now);
  if (price && !price.indicative) return price.value;
}

export function testnetOptionPayoff(
  { kind, side, amount, strike, premium }: Pick<OptionTerms, "kind" | "side" | "amount" | "strike" | "premium">,
  tokenDecimals: number,
) {
  const isCall = kind === "Call";
  const isBuy = side === "Buy";
  const zero = BigInt(0);
  const one = BigInt(1);
  const tokenScale = 10 ** tokenDecimals;
  const priceScale = Number(PRICE_SCALE);
  const premiumInPriceUnits = premium * PRICE_SCALE;
  const maximumPutPayout = amount * (strike - one) / PRICE_SCALE;

  function netAtPrice(price: bigint) {
    // Calls pay floored base units. Value that payout in quote at expiration.
    // Puts pay floored quote units directly. Neither leg deducts a protocol fee.
    const gross = isCall
      ? price > strike ? (amount * (price - strike) / price) * price : zero
      : price < strike ? (amount * (strike - price) / PRICE_SCALE) * PRICE_SCALE : zero;
    return gross - premiumInPriceUnits;
  }

  let breakEven: bigint | undefined;
  if (isCall && amount > one) {
    // Flooring removes less than one base atom. Use it to bound the search
    // above the theoretical break-even.
    let low = strike + (premiumInPriceUnits - one) / amount;
    let high = (amount * strike + premiumInPriceUnits + amount - BigInt(2)) / (amount - one);
    while (high - low > one) {
      const mid = (low + high) / BigInt(2);
      if (netAtPrice(mid) >= zero) high = mid;
      else low = mid;
    }
    if (high <= MAX_AMOUNT) breakEven = high;
  } else if (!isCall && maximumPutPayout >= premium) {
    // Last price where the floored quote payout still covers the premium.
    breakEven = strike - (premiumInPriceUnits + amount - one) / amount;
  }

  const premiumValue = Number(premium) / tokenScale;
  const highestBuyerProfit = isCall
    ? amount > one ? Infinity : 0
    : Math.max(0, Number(maximumPutPayout - premium) / tokenScale);
  return {
    strike: Number(strike) / priceScale,
    breakEven: breakEven === undefined ? undefined : Number(breakEven) / priceScale,
    maxProfit: isBuy ? highestBuyerProfit : premiumValue,
    maxLoss: isBuy ? premiumValue : highestBuyerProfit,
    pnlAtIndex: (price: bigint) => {
      const net = netAtPrice(price);
      // Value the floored call payout to the nearest quote atom for display only.
      const magnitude = ((net < zero ? -net : net) + PRICE_SCALE / BigInt(2)) / PRICE_SCALE;
      return (net >= zero) === isBuy ? magnitude : -magnitude;
    },
    pnlAtPrice: (price: number) => {
      const pnl = Number(netAtPrice(BigInt(Math.max(1, Math.round(price * priceScale))))) / (priceScale * tokenScale);
      return isBuy ? pnl : -pnl;
    },
  };
}

export function parseOptionsExpiry(input: string) {
  const normalized = input.trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(normalized)) return undefined;
  const value = Date.parse(normalized + "Z");
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 19) !== normalized) return undefined;
  return value / 1000;
}

export function formatOptionsExpiry(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

export function optionsTotalPremium(input: string, amount: bigint, baseDecimals: number, quoteDecimals: number) {
  const match = /^(\d+)(?:\.(\d*))?$/.exec(input.trim().replace(/^\./, "0."));
  const maxDecimals = Math.max(4, baseDecimals + quoteDecimals, 39 + quoteDecimals - baseDecimals);
  if (!match || match[1].length > 39 || (match[2]?.length ?? 0) > maxDecimals) {
    throw new Error(`Enter a limit price with at most ${maxDecimals} decimal places.`);
  }
  const fraction = match[2] ?? "";
  const divisor = BigInt(10) ** BigInt(fraction.length + baseDecimals);
  const numerator = BigInt(match[1] + fraction) * amount * BigInt(10) ** BigInt(quoteDecimals);
  const total = (numerator + divisor / BigInt(2)) / divisor;
  if (total <= BigInt(0) || total > MAX_AMOUNT) {
    throw new Error("The total premium must be a positive amount in range.");
  }
  return total;
}

export function compatibleOrders(first: LedgerOrder, second: LedgerOrder, now: number) {
  if (first.status !== "Open" || second.status !== "Open" || first.side === second.side
    || first.trader === second.trader || first.expiry <= now || first.expiry !== second.expiry
    || first.kind !== second.kind || first.amount !== second.amount || first.strike !== second.strike) return false;
  const [buy, sell] = first.side === "Buy" ? [first, second] : [second, first];
  return buy.premium >= sell.premium;
}
