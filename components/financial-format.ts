const financialFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  useGrouping: true,
});

const integerFormatter = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0,
  useGrouping: true,
});

function normalizeRoundedZero(value: number) {
  return Math.abs(value) < 0.005 ? 0 : value;
}

export function formatFinancial(value: number | bigint, decimals = 0) {
  if (typeof value === "bigint") return formatOptionsFixedUnits(value, decimals, 2, true);
  if (!Number.isFinite(value)) return "—";
  return financialFormatter.format(normalizeRoundedZero(value));
}

// Minimum display digits are independent of accepted input precision and ledger scales.
const optionsMarkets: Record<string, { price: number; strike: number }> = {
  XLM: { price: 4, strike: 4 },
  BTC: { price: 2, strike: 0 },
  ETH: { price: 2, strike: 0 },
  XAU: { price: 2, strike: 2 },
  PAXG: { price: 2, strike: 2 },
  XAUT: { price: 2, strike: 2 },
};

export function optionsStrikeDigits(base: string) {
  return optionsMarkets[base]?.strike ?? 2;
}

// Keep user decimals and scaled integers out of Number, including legacy 14-place strikes.
export function formatOptionsDecimal(raw: string, minimum: number) {
  if (!raw || raw === "." || !/^\d*(?:\.\d*)?$/.test(raw)) return raw;
  const [whole, fraction = ""] = raw.split(".");
  const digits = fraction.replace(/0+$/, "").padEnd(minimum, "0");
  const grouped = integerFormatter.format(BigInt(whole || "0"));
  return digits ? grouped + "." + digits : grouped;
}

const decimalFormats = new Map<string, Intl.NumberFormat>();

function displayNumber(value: number, minimum: number, maximum: number) {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  // Keep the first significant digits even below the usual price or token increment.
  if (magnitude > 0 && magnitude < 10 ** -maximum) {
    maximum = Math.ceil(-Math.log10(magnitude)) + 3;
    if (maximum > 14) return value.toExponential(3);
  }
  const key = minimum + "/" + maximum;
  let formatter = decimalFormats.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: minimum, maximumFractionDigits: maximum });
    decimalFormats.set(key, formatter);
  }
  return (value < 0 ? "−" : "") + formatter.format(magnitude);
}

export function formatOptionsStrike(value: number | bigint, base: string) {
  return optionsAmount(value, 14, optionsStrikeDigits(base));
}

export function optionsPriceDigits(price: number, base: string) {
  return optionsMarkets[base]?.price ?? (Math.abs(price) < 1 ? 4 : 2);
}

export function formatOptionsPrice(value: number | bigint, base: string) {
  const price = typeof value === "bigint" ? Number(value) / 1e14 : value;
  const places = optionsPriceDigits(price, base);
  if (typeof value === "bigint" && Math.abs(price) >= 10 ** -places) {
    return formatOptionsFixedUnits(value, 14, places, true);
  }
  return displayNumber(price, places, places);
}

export function formatUnitPremium(value: number) {
  return value > 0 ? displayNumber(value, 2, 8) : "—";
}

// Model quotes carry floating-point tails. Keep extra detail for sub-cent estimates.
export function formatOptionsEstimate(value: number, precision: number) {
  if (!(value > 0)) return "—";
  const places = Math.max(2, precision, 3 - Math.floor(Math.log10(value)));
  return displayNumber(value, 2, Math.min(places, 8));
}

export function formatOptionsGreek(value: number) {
  return (value > 0 && Number.isFinite(value) ? "+" : "") + displayNumber(value, 4, 6);
}

export function formatOptionsFixedUnits(value: bigint, decimals: number, displayDecimals: number, group = false) {
  const displayScale = BigInt(10) ** BigInt(displayDecimals);
  const absolute = value < BigInt(0) ? -value : value;
  const scale = BigInt(10) ** BigInt(decimals);
  const rounded = (absolute * displayScale + scale / BigInt(2)) / scale;
  const sign = value < BigInt(0) && rounded > BigInt(0) ? "−" : "";
  const whole = rounded / displayScale;
  return `${sign}${group ? integerFormatter.format(whole) : whole}.${String(rounded % displayScale).padStart(displayDecimals, "0")}`;
}

function optionsAmount(value: number | bigint, decimals: number, minimum: number) {
  if (typeof value === "number") return displayNumber(value, minimum, Math.max(minimum, decimals));
  const absolute = value < 0 ? -value : value;
  const raw = decimals ? formatOptionsFixedUnits(absolute, decimals, decimals) : String(absolute);
  return (value < 0 ? "−" : "") + formatOptionsDecimal(raw, minimum);
}

export function formatOptionsQuantity(value: number | bigint, decimals = 7) {
  return optionsAmount(value, decimals, 0);
}

export function formatOptionsTokenAmount(value: number | bigint, asset: string, decimals = 7) {
  return optionsAmount(value, decimals, asset === "USDC" || asset === "USDT" ? 2 : 0);
}

export function formatSignedOptionsTokenAmount(value: number, asset: string) {
  return (value > 0 && Number.isFinite(value) ? "+" : "") + formatOptionsTokenAmount(value, asset);
}

export function formatFinancialWithAsset(value: number, asset: string) {
  return `${formatFinancial(value)} ${asset}`;
}

export function formatSignedFinancial(value: number) {
  if (!Number.isFinite(value)) return "—";
  const normalized = normalizeRoundedZero(value);
  if (normalized === 0) return formatFinancial(0);
  return `${normalized > 0 ? "+" : "−"}${formatFinancial(Math.abs(normalized))}`;
}

export function formatInteger(value: number) {
  if (!Number.isFinite(value)) return "—";
  return integerFormatter.format(value);
}

export function nextDecimalInputValue(
  currentValue: string,
  key: string,
  replaceAll: boolean,
  maximumFractionDigits = 7,
) {
  const current = currentValue.replaceAll(",", "");

  if (/^\d$/.test(key)) {
    const base = replaceAll ? "" : current;
    const fraction = base.split(".")[1];
    if (fraction !== undefined && fraction.length >= maximumFractionDigits) return current;
    return `${base}${key}`;
  }

  if (key === ".") {
    const base = replaceAll ? "" : current;
    if (base.includes(".")) return current;
    return `${base || "0"}.`;
  }

  if (key === "Backspace") return replaceAll ? "" : current.slice(0, -1);
  if (key === "Delete") return "";
  return undefined;
}
