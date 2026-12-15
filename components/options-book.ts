import type { LedgerOrder } from "./options-model";

// Compare the ratios before rounding or converting either token to floating point.
export function compareUnitPremium(left: LedgerOrder, right: LedgerOrder) {
  const difference = left.premium * right.amount - right.premium * left.amount;
  return difference < 0 ? -1 : difference > 0 ? 1 : 0;
}

export function unitPremium(order: Pick<LedgerOrder, "premium" | "amount">, baseDecimals: number, quoteDecimals: number) {
  return Number(order.premium * BigInt(10) ** BigInt(baseDecimals))
    / Number(order.amount * BigInt(10) ** BigInt(quoteDecimals));
}

type LedgerLevels = { bid: LedgerOrder[]; ask: LedgerOrder[] };

export function ledgerBook(orders: LedgerOrder[], expiry: number, now: number) {
  const strikes = new Map<bigint, { Call: LedgerLevels; Put: LedgerLevels }>();
  for (const order of orders) {
    if (order.expiry !== expiry || order.expiry <= now || order.status !== "Open"
      || order.amount <= 0 || order.premium <= 0 || order.strike <= 0) continue;

    let row = strikes.get(order.strike);
    if (!row) {
      row = { Call: { bid: [], ask: [] }, Put: { bid: [], ask: [] } };
      strikes.set(order.strike, row);
    }
    const bid = order.side === "Buy";
    const level = bid ? row[order.kind].bid : row[order.kind].ask;
    const improvement = level.length ? compareUnitPremium(order, level[0]) * (bid ? 1 : -1) : 1;
    if (improvement > 0) level.length = 0;
    if (improvement >= 0) level.push(order);
  }
  for (const row of strikes.values()) {
    for (const { bid, ask } of [row.Call, row.Put]) {
      bid.sort((a, b) => a.id - b.id);
      ask.sort((a, b) => a.id - b.id);
    }
  }
  return strikes;
}
