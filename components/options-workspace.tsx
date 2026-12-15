"use client";

import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  AssetPairSelector,
  type AssetPairId,
  assetPairOptions,
} from "./asset-pair-selector";
import {
  OptionDetailDrawer, payoffAtPrice,
  OptionWholeOrderField,
  OptionsExpiryButtons,
  type OptionsExpiryChoice,
  type OptionDrawerConfiguration,
  type OptionDrawerContract,
  type OptionDrawerRequest,
  type OptionOrderMode,
} from "./option-detail-drawer";
import {
  CURRENT_USER,
  PROTOCOL_FEE_RATE,
  availableOrdersForAction,
  availableWalletBalance,
  buildTheoreticalQuote,
  cancelOptionOrder,
  closeOptionPosition,
  createInitialMarketState,
  displayOrderStatus,
  getExpiration,
  isOrderActive,
  marketConfigs,
  optionExpirations,
  recommendedStrike,
  shortenAddress,
  submitOptionOrder,
  type ExpirationId,
  type OptionOrder,
  type OptionPosition,
  type OptionSide,
  type OptionsMarketState,
  type OrderDraft,
  type OrderSide,
  type SubmissionResult,
} from "./options-market";
import {
  formatFinancial, formatOptionsPrice, formatOptionsQuantity, formatOptionsStrike,
  formatOptionsTokenAmount, formatSignedOptionsTokenAmount, formatUnitPremium,
} from "./financial-format";
import { OptionsInlineFeedback, type OptionsFeedback } from "./options-feedback";
import { OptionsPositions } from "./options-positions";
import { OptionsLoadingContent } from "./options-loading-content";
import { useWallet } from "./wallet-provider";
import { usePortfolioRecords } from "./use-portfolio-records";

type MobileSide = "calls" | "puts";
type DrawerState = OptionDrawerRequest & {
  pairId: AssetPairId;
  side: OptionSide;
  strike: number;
  expirationId: ExpirationId;
};
type OrderFilter = "open" | "unfilled" | "history";

function createPublicMarketState(): OptionsMarketState {
  const initialState = createInitialMarketState();
  return {
    ...initialState,
    orders: initialState.orders.filter((order) => order.owner !== CURRENT_USER && order.recipient !== CURRENT_USER),
    fills: [],
    positions: [],
    notifications: [],
  };
}

function currentPriceMarker({ colSpan, label }: { colSpan: number; label: string }) {
  return (
    <tr className="options-current-price-row">
      <td colSpan={colSpan}><span>{label}</span></td>
    </tr>
  );
}

const CurrentPriceRow = currentPriceMarker;

export function useExpirationCountdown(timestamp: number) {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 30_000);
    return () => window.clearInterval(timer);
  }, [timestamp]);

  if (now === null) return "Calculating…";
  const remaining = Math.max(0, timestamp - now);
  if (remaining === 0) return "Expired";
  const totalMinutes = Math.floor(remaining / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  return `${days}d ${String(hours).padStart(2, "0")}h ${String(minutes).padStart(2, "0")}m`;
}

function useLiveNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function formatDuration(milliseconds: number) {
  if (milliseconds <= 0) return "Expired";
  const totalMinutes = Math.floor(milliseconds / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  return days > 0 ? `${days}d ${hours}h ${minutes}m` : `${hours}h ${minutes}m`;
}

function absoluteTimestamp(timestamp: number) {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(timestamp);
}

function shortDate(timestamp: number) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(timestamp);
}

function signedPercent(value: number) {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) return "0.00%";
  return `${value > 0 ? "+" : "\u2212"}${formatFinancial(Math.abs(value))}%`;
}

function valueTone(value: number) {
  if (value === 0) return "is-neutral";
  return value > 0 ? "is-positive" : "is-negative";
}

function historyPositionMetrics(position: OptionPosition) {
  const market = marketConfigs[position.pairId];
  const exit = position.exitPremium ?? position.premium;
  const direction = position.direction === "long" ? 1 : -1;
  const pnl = (exit - position.premium) * position.quantity * direction;
  const denominator = position.direction === "long"
    ? position.premium * position.quantity
    : position.optionSide === "call"
      ? market.currentPrice * market.contractSize * position.quantity
      : position.strike * market.contractSize * position.quantity;
  return { market, exit, pnl, roi: denominator > 0 ? (pnl / denominator) * 100 : 0 };
}

function OptionIdentity({ pairId, strike, side, expirationId, now }: Pick<OptionPosition, "pairId" | "strike" | "expirationId"> & { side: OptionSide; now?: number }) {
  const market = marketConfigs[pairId];
  const expiration = getExpiration(expirationId);
  return (
    <div className="options-order-identity">
      <strong>{market.base} {formatOptionsStrike(strike, market.base)} {side === "call" ? "Call" : "Put"}</strong>
      <small>{market.base} / {market.quote}</small>
      <small>{expiration.label}{now === undefined ? "" : `, ${formatDuration(expiration.timestamp - now)} remaining`}</small>
    </div>
  );
}

export function MyOrders({ counts, unfilledNote, children, loading }: {
  loading?: boolean;
  counts: Record<OrderFilter, number>;
  unfilledNote?: string;
  children: (filter: OrderFilter) => ReactNode;
}) {
  const [filter, setFilter] = useState<OrderFilter>("open");
  const countLabel = filter === "open"
    ? `${counts.open} open ${counts.open === 1 ? "position" : "positions"}`
    : filter === "unfilled"
      ? `${counts.unfilled} unfilled ${counts.unfilled === 1 ? "order" : "orders"}`
      : `${counts.history} historical ${counts.history === 1 ? "trade" : "trades"}`;

  return (
    <section className="options-my-orders" aria-labelledby="my-orders-title">
      <div className="options-my-orders-heading">
        <h2 id="my-orders-title">Positions &amp; Orders</h2>
        <span aria-live="polite">{loading ? <span className="trade-skeleton position-placeholder" /> : countLabel}</span>
      </div>

      <div className="trade-segmented options-order-filters" role="tablist" aria-label="Positions & Orders">
        {(["open", "unfilled", "history"] as const).map((id) => (
          <button type="button" role="tab" aria-selected={filter === id} key={id} onClick={() => setFilter(id)}>
            {id === "open" ? "Positions" : id === "unfilled" ? "Unfilled Orders" : "History"}
          </button>
        ))}
      </div>

      {filter === "unfilled" && unfilledNote && <p className="options-reservation-note">{unfilledNote}</p>}
      {children(filter)}
    </section>
  );
}



function PreviewOrders({
  state,
  onCancel,
  onEdit,
  onClosePosition,
}: {
  state: OptionsMarketState;
  onCancel: (orderId: string) => void;
  onEdit: (order: OptionOrder) => void;
  onClosePosition: (position: OptionPosition) => void;
}) {
  const now = useLiveNow();
  const openPositions = state.positions
    .filter((position) => position.status === "open")
    .sort((left, right) => right.openedAt - left.openedAt);
  const unfilledOrders = state.orders
    .filter((order) => order.owner === CURRENT_USER && displayOrderStatus(order, now) === "open")
    .sort((left, right) => right.createdAt - left.createdAt);
  const closedPositions = state.positions
    .filter((position) => position.status !== "open")
    .sort((left, right) => (right.closedAt ?? right.openedAt) - (left.closedAt ?? left.openedAt));
  const inactiveOrders = state.orders
    .filter((order) => order.owner === CURRENT_USER && order.status !== "filled" && displayOrderStatus(order, now) === "cancelled")
    .sort((left, right) => (right.cancelledAt ?? right.expiresAt) - (left.cancelledAt ?? left.expiresAt));
  const historyCount = closedPositions.length + inactiveOrders.length;
  return (
    <MyOrders
      counts={{ open: openPositions.length, unfilled: unfilledOrders.length, history: historyCount }}
      unfilledNote="Unused reservations release when an order is cancelled or expires."
    >
      {filter => <>
      {filter === "open" && <OptionsPositions preview now={Math.floor(now / 1000)} positions={openPositions.map(position => {
        const { base, quote, contractSize, currentPrice } = marketConfigs[position.pairId];
        const { strike, optionSide, direction, premium, quantity } = position;
        const expiry = getExpiration(position.expirationId).timestamp;
        const long = direction === "long";
        const call = optionSide === "call";
        const size = quantity * contractSize;
        const total = quantity * premium;
        const fee = total * PROTOCOL_FEE_RATE;
        const effective = (long ? total + fee : total - fee) / size;
        const breakEven = call ? strike + effective : strike - effective;
        const pnlAtPrice = (price: number) => payoffAtPrice(price, strike, optionSide, long ? "buy" : "sell", size, total, fee);
        return {
          id: position.id, base, quote, strike, long, call, expiry: expiry / 1000,
          size: formatOptionsQuantity(size) + " " + base, premium: formatOptionsTokenAmount(total, quote) + " " + quote,
          perUnit: total / size, counterparty: shortenAddress(position.counterparty),
          collateral: call ? formatOptionsQuantity(size) + " " + base : formatOptionsTokenAmount(size * strike, quote) + " " + quote,
          index: currentPrice, pnl: pnlAtPrice(currentPrice),
          payoff: { strike, breakEven: breakEven > 0 ? breakEven : undefined, pnlAtPrice },
          action: now < expiry && <button type="button" className="trade-button trade-button--secondary" onClick={() => onClosePosition(position)}>
            {long ? "Sell position" : "Buy to close"}
          </button>,
        };
      })} />}

      {filter === "unfilled" && (unfilledOrders.length ? (
        <div className="trade-table-wrap options-orders-table-wrap">
          <table className="trade-table options-orders-table options-unfilled-table">
            <caption className="trade-sr-only">Your unfilled option orders</caption>
            <thead><tr><th>Options</th><th>Side</th><th className="is-numeric">Premium</th><th className="is-numeric">Size</th><th>Opened</th><th>Status</th><th className="is-center">Actions</th></tr></thead>
            <tbody>{unfilledOrders.map((order) => {
              const selectedMarket = marketConfigs[order.pairId];
              return (
                <tr key={order.id}>
                  <td data-label="Options"><OptionIdentity pairId={order.pairId} strike={order.strike} side={order.optionSide} expirationId={order.expirationId} /></td>
                  <td data-label="Side"><span className={`option-order-side option-order-side--${order.orderSide}`}>{order.orderSide}</span></td>
                  <td className="is-numeric" data-label="Premium">{formatOptionsTokenAmount(order.limitPremium, selectedMarket.quote)} {selectedMarket.quote}</td>
                  <td className="is-numeric" data-label="Size">{formatOptionsTokenAmount(order.remainingQuantity * order.contractSize, selectedMarket.base)} {selectedMarket.base}</td>
                  <td data-label="Opened"><time dateTime={new Date(order.createdAt).toISOString()} title={absoluteTimestamp(order.createdAt)} aria-label={`Opened ${absoluteTimestamp(order.createdAt)}`}>{formatDuration(now - order.createdAt).replace("Expired", "0h 0m")}</time></td>
                  <td data-label="Status"><span className="option-order-status option-order-status--waiting">Waiting</span></td>
                  <td className="options-order-actions"><button type="button" onClick={() => onEdit(order)}>Edit</button><button className="is-negative" type="button" onClick={() => onCancel(order.id)}>Cancel</button></td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      ) : <div className="options-orders-empty"><strong>No unfilled orders</strong></div>)}

      {filter === "history" && (historyCount ? (
        <div className="trade-table-wrap options-orders-table-wrap">
          <table className="trade-table options-orders-table options-history-table">
            <caption className="trade-sr-only">Your option trade history</caption>
            <thead><tr><th>Options</th><th>Side</th><th className="is-numeric">Size</th><th>Opened</th><th>Closed / settled</th><th className="is-numeric">Entry premium</th><th className="is-numeric">Exit / settlement</th><th className="is-numeric">Realized P&amp;L</th><th className="is-numeric">ROI</th><th>Status</th></tr></thead>
            <tbody>
              {[...closedPositions.map((position) => ({ kind: "position" as const, at: position.closedAt ?? position.openedAt, position })), ...inactiveOrders.map((order) => ({ kind: "order" as const, at: order.status === "open" && order.expiresAt <= now ? order.expiresAt : order.cancelledAt ?? order.createdAt, order }))]
                .sort((left, right) => right.at - left.at)
                .map((record) => {
                  if (record.kind === "order") {
                    const order = record.order;
                    const expired = order.status === "open" && order.expiresAt <= now;
                    return <tr key={order.id}>
                      <td data-label="Options"><OptionIdentity pairId={order.pairId} strike={order.strike} side={order.optionSide} expirationId={order.expirationId} /></td>
                      <td data-label="Side"><span className={`option-order-side option-order-side--${order.orderSide}`}>{order.orderSide}</span></td>
                      <td className="is-numeric" data-label="Size">{formatOptionsTokenAmount(order.quantity * order.contractSize, marketConfigs[order.pairId].base)} {marketConfigs[order.pairId].base}</td>
                      <td data-label="Opened"><time dateTime={new Date(order.createdAt).toISOString()} title={absoluteTimestamp(order.createdAt)}>{shortDate(order.createdAt)}</time></td>
                      <td data-label="Closed / settled" title={expired ? absoluteTimestamp(order.expiresAt) : "Cancelled before execution"}>{expired ? shortDate(order.expiresAt) : "Not executed"}</td>
                      <td className="is-numeric" data-label="Entry premium">{formatOptionsTokenAmount(order.limitPremium, marketConfigs[order.pairId].quote)} {marketConfigs[order.pairId].quote}</td>
                      <td className="is-numeric" data-label="Exit / settlement">—</td>
                      <td className="is-numeric" data-label="Realized P&amp;L">—</td>
                      <td className="is-numeric" data-label="ROI">—</td>
                      <td data-label="Status"><span className="option-order-status option-order-status--cancelled">{expired ? "Expired" : "Cancelled"}</span></td>
                    </tr>;
                  }
                  const position = record.position;
                  const { market: selectedMarket, exit, pnl, roi } = historyPositionMetrics(position);
                  const side = position.direction === "long" ? "buy" : "sell";
                  return <tr key={position.id}>
                    <td data-label="Options"><OptionIdentity {...position} side={position.optionSide} /></td>
                    <td data-label="Side"><span className={`option-order-side option-order-side--${side}`}>{side}</span></td>
                    <td className="is-numeric" data-label="Size">{formatOptionsTokenAmount(position.quantity * selectedMarket.contractSize, selectedMarket.base)} {selectedMarket.base}</td>
                    <td data-label="Opened" title={absoluteTimestamp(position.openedAt)}>{shortDate(position.openedAt)}</td>
                    <td data-label="Closed / settled" title={absoluteTimestamp(position.closedAt ?? position.openedAt)}>{shortDate(position.closedAt ?? position.openedAt)}</td>
                    <td className="is-numeric" data-label="Entry premium">{formatOptionsTokenAmount(position.premium, selectedMarket.quote)} {selectedMarket.quote}</td>
                    <td className="is-numeric" data-label="Exit / settlement">{formatOptionsTokenAmount(exit, selectedMarket.quote)} {selectedMarket.quote}</td>
                    <td className={`is-numeric option-performance ${valueTone(pnl)}`} data-label="Realized P&amp;L">{formatSignedOptionsTokenAmount(pnl, selectedMarket.quote)} {selectedMarket.quote}</td>
                    <td className={`is-numeric option-performance ${valueTone(roi)}`} data-label="ROI">{signedPercent(roi)}</td>
                    <td data-label="Status"><span className="option-order-status option-order-status--filled">{position.status === "settled" ? "Settled" : "Closed"}</span></td>
                  </tr>;
                })}
            </tbody>
          </table>
        </div>
      ) : <div className="options-orders-empty"><strong>No trade history yet</strong></div>)}
      </>}
    </MyOrders>
  );
}

export function WalletOrdersGate({ isConnecting, isReady, onConnect }: { isConnecting: boolean; isReady: boolean; onConnect: () => void }) {
  return (
    <section className="options-my-orders wallet-private-gate" aria-labelledby="my-orders-title">
      <div className="options-my-orders-heading"><h2 id="my-orders-title">Positions &amp; Orders</h2></div>
      <div className="wallet-private-gate-content">
        <strong>Connect your wallet to view positions and orders</strong>
        <span>Private trading activity stays hidden until authentication succeeds.</span>
        <button className="trade-button trade-button--primary wallet-connect-button" type="button" disabled={!isReady || isConnecting} onClick={onConnect}>
          {isConnecting ? "Connecting…" : "Connect wallet"}
        </button>
      </div>
    </section>
  );
}

export function OptionsMarketHeader({ description = "Peer-to-peer European-style options", pair, priceLabel, price, priceTitle, priceLoading }: {
  description?: string; pair: ReactNode; priceLabel: string; price: string; priceTitle?: string; priceLoading?: boolean;
}) {
  return (
    <header className="options-page-header">
      <div className="options-title-block">
        <h1>Options</h1>
        <p>{description}</p>
      </div>
      <dl className="options-market-summary">
        <div className="options-market-pair">
          <dt>Underlying market</dt>
          <dd>{pair}</dd>
        </div>
        <div>
          <dt>{priceLabel}</dt>
          <dd className="trade-number options-current-price-value" title={priceTitle}>
            {priceLoading === undefined ? price :
              <OptionsLoadingContent className="options-price-loading" loading={priceLoading}>{price}</OptionsLoadingContent>}
          </dd>
        </div>
      </dl>
    </header>
  );
}

export function OptionsExpirySelector<T extends string>({ expiry, choices, onChange, emptyLabel, disabled, loading }: {
  expiry: { id: T; timestamp: number } | undefined;
  choices: ReadonlyArray<OptionsExpiryChoice<T>>;
  onChange: (value: T) => void;
  emptyLabel?: string;
  disabled?: boolean;
  loading?: boolean;
}) {
  const countdown = useExpirationCountdown(expiry?.timestamp ?? 0);
  const status = expiry ? countdown : emptyLabel;
  const buttons = choices.length > 0 && <OptionsExpiryButtons className="options-expiration-options" label="Option expiration date"
    value={expiry?.id} choices={choices} disabled={disabled} onChange={onChange} />;
  return (
    <section className="options-expiration-bar" aria-labelledby="expiration-title">
      <div className="options-expiration-copy">
        <strong id="expiration-title">Option expiration:</strong>
        <span>{loading === undefined ? status :
          <OptionsLoadingContent className="options-countdown-loading" loading={loading}>{status}</OptionsLoadingContent>}
        </span>
      </div>
      {loading === undefined ? buttons : (loading || buttons) &&
        <OptionsLoadingContent as="div" className="options-expiry-dates-loading" loading={loading} placeholder={
          <div className="trade-segmented options-expiry-date-skeleton">
            <span className="trade-skeleton" />
          </div>
        }>{buttons}</OptionsLoadingContent>}
    </section>
  );
}

export function OptionsOrderBookToolbar({ description, createOrder }: {
  description: string; createOrder: ReactNode;
}) {
  return (
    <div className="options-market-toolbar">
      <div><strong>Peer-to-peer order book</strong><span>{description}</span></div>
      {createOrder}
    </div>
  );
}

type ChainQuote = {
  price: number;
  size: string;
  selected?: boolean;
  onSelect: () => void;
  disabled?: boolean;
  own?: boolean;
  count?: number;
};

type ChainSide = { bid?: ChainQuote; ask?: ChainQuote };
export type OptionsChainRow = {
  key: string;
  strike: string;
  call: ChainSide;
  put: ChainSide;
  onCreate?: (action: OrderSide, optionSide: OptionSide) => void;
};

const columns = {
  bidSize: "Bid Size", bid: "Bid", ask: "Ask", askSize: "Ask Size", strike: "Strike",
};
const quotes = ["bidSize", "bid", "ask", "askSize"] as const;
const desktopColumns = [...quotes, "strike", ...quotes] as const;
const mobileColumns = ["strike", ...quotes] as const;

function MarketActionButton({ row, side, level, base, quote }: {
  row: OptionsChainRow; side: OptionSide; level: "bid" | "ask"; base: string; quote: string;
}) {
  const order = row[side][level];
  const createSide = level === "bid" ? "buy" : "sell";
  const fillSide = level === "bid" ? "sell" : "buy";
  const action = (order ? fillSide : createSide) === "buy" ? "Buy" : "Sell";
  const label = `${action} ${side === "call" ? "Call" : "Put"} at ${row.strike} strike`;
  const canCreate = !order && Boolean(row.onCreate);
  const price = order && formatUnitPremium(order.price);
  const count = order?.count && order.count > 1 ? ` · ${order.count} whole orders` : "";
  const description = order
    ? `${label} for ${price} ${quote} per ${base}, ${order.size} ${base}${count}${order.own ? " · Your order" : ""}`
    : canCreate ? `Create order: ${label}` : `No ${level} for ${side} at ${row.strike} strike`;
  return (
    <button
      className={`option-quote-button option-quote-button--${level}${order?.selected ? " is-selected" : ""}${canCreate ? " option-quote-button--empty" : ""}`}
      type="button"
      disabled={order ? order.disabled : !canCreate}
      aria-label={description}
      title={description}
      aria-pressed={order ? Boolean(order.selected) : undefined}
      onClick={order ? order.onSelect : () => row.onCreate?.(createSide, side)}
    >
      <span className="option-quote-surface">
        {order ? <span>{price}</span> : <span className="option-quote-empty-label" aria-hidden="true">—</span>}
        {canCreate && <span className="option-quote-create-label" aria-hidden="true">Create order</span>}
      </span>
    </button>
  );
}

function OptionsChainTable({ base, quote, expiryLabel, mobileSide, loading, rows, markerIndex, markerLabel, emptyLabel }: ChainProps & {
  mobileSide?: MobileSide;
}) {
  const fields = mobileSide ? mobileColumns : desktopColumns;
  const groups = !mobileSide && <>
    <colgroup span={quotes.length} />
    <colgroup />
    <colgroup span={quotes.length} />
  </>;
  const headers = (
    <thead>
      {!mobileSide && <tr className="options-group-row">
        <th className="options-call-heading" scope="colgroup" colSpan={quotes.length}>Calls</th>
        <th className="options-strike-heading" scope="col" rowSpan={2}>Strike <span>{quote}</span></th>
        <th className="options-put-heading" scope="colgroup" colSpan={quotes.length}>Puts</th>
      </tr>}
      <tr>{fields.map((field, index) => !mobileSide && field === "strike" ? null :
        <th key={index} scope="col" className={`option-heading-${field}`}>{columns[field]}</th>)}</tr>
    </thead>
  );
  const longStrike = rows.some(row => row.strike.length > 10);
  const tableClass = `trade-table ${mobileSide ? "options-mobile-table" : "options-table"}${longStrike ? " has-long-strikes" : ""}`;
  const optionTypes = mobileSide === "calls" ? "Call" : mobileSide === "puts" ? "Put" : "Call and Put";

  function cell(row: OptionsChainRow, field: keyof typeof columns, index: number) {
    if (field === "strike") {
      return <th key={index} className="trade-strike options-strike-cell" scope="row">{row.strike}</th>;
    }
    const side = mobileSide === "calls" || (!mobileSide && index < quotes.length) ? "call" : "put";
    if (field === "bid" || field === "ask") {
      return <td key={index} className="option-quote-cell">
        <MarketActionButton row={row} side={side} level={field} base={base} quote={quote} />
      </td>;
    }
    const level = row[side][field === "bidSize" ? "bid" : "ask"];
    return <td key={index} className={`is-numeric option-level-size${level ? "" : " is-empty"}`}
      title={level && `${level.size} ${base}${level.count && level.count > 1 ? " across " + level.count + " whole orders" : ""}`}>
      {level?.size ?? "—"}
    </td>;
  }

  const table = (
    <table className={tableClass} aria-busy={loading || undefined}>
      <caption className="trade-sr-only">{base} {optionTypes} bids and asks in {quote} per {base} by strike for {expiryLabel}</caption>
      {groups}
      {headers}
      <tbody>
        {rows.length === 0 && emptyLabel && <tr><td colSpan={fields.length}>{emptyLabel}</td></tr>}
        {rows.map((row, index) => <Fragment key={row.key}>
          {index === markerIndex && markerLabel && <CurrentPriceRow colSpan={fields.length} label={markerLabel} />}
          <tr>{fields.map((field, column) => cell(row, field, column))}</tr>
        </Fragment>)}
        {rows.length > 0 && markerIndex === -1 && markerLabel && <CurrentPriceRow colSpan={fields.length} label={markerLabel} />}
      </tbody>
    </table>
  );
  return (
    <div className={`trade-table-wrap ${mobileSide ? "options-mobile-table-wrap" : "options-desktop-chain"}`}>
      {loading === undefined ? table : <div className="options-chain-table-stack" data-chain-loading={loading}>
        <div className="options-chain-results"><div>{table}</div></div>
        <div className="options-chain-skeleton" aria-hidden="true">
          <div>
            <table className={tableClass}>
              {groups}
              {headers}
              <tbody>
                {Array.from({ length: 5 }, (_, row) => <tr key={row}>
                  {fields.map((field, index) => field === "strike"
                    ? <th key={index} className="trade-strike options-strike-cell"><span className="trade-skeleton options-chain-skeleton-bar" /></th>
                    : <td key={index} className={field.endsWith("Size") ? "option-level-size" : "option-quote-cell"}>
                      <span className="trade-skeleton options-chain-skeleton-bar" />
                    </td>)}
                </tr>)}
              </tbody>
            </table>
          </div>
        </div>
      </div>}
    </div>
  );
}

type ChainProps = {
  base: string; quote: string; expiryLabel: string; rows: OptionsChainRow[];
  markerIndex: number; markerLabel?: string; emptyLabel?: string; loading?: boolean;
};

export function OptionsChain(props: ChainProps) {
  const [mobileSide, setMobileSide] = useState<MobileSide>("calls");
  const hasPair = props.base !== "—" && props.quote !== "—";
  return (
    <section className="options-chain-panel" aria-labelledby="options-chain-title">
      <div className="options-chain-heading">
        <h2 id="options-chain-title">{hasPair ? `${props.base} / ${props.quote} options chain` : "Options chain"}</h2>
      </div>
      <OptionsChainTable {...props} />
      <div className="options-mobile-chain">
        <div className="trade-segmented options-side-toggle" role="group" aria-label="Option type">
          <button type="button" aria-pressed={mobileSide === "calls"} onClick={() => setMobileSide("calls")}>Calls</button>
          <button type="button" aria-pressed={mobileSide === "puts"} onClick={() => setMobileSide("puts")}>Puts</button>
        </div>
        <OptionsChainTable {...props} mobileSide={mobileSide} />
      </div>
    </section>
  );
}

export function OptionsWorkspace() {
  const { address, balanceStatus, balances, connect, isAuthenticated, isConnecting, isReady, refreshBalances } = useWallet();
  const [pairId, setPairId] = useState<AssetPairId>(assetPairOptions[0].id);
  const now = useLiveNow();
  const [expirationId, setExpirationId] = useState<ExpirationId>(() =>
    optionExpirations.find(expiration => expiration.timestamp > now)?.id ?? optionExpirations[0].id);
  const history = usePortfolioRecords(isAuthenticated ? address : undefined);
  const publicMarket = useMemo(() => createPublicMarketState(), []);
  const marketState = history.data?.options ?? publicMarket;
  const setMarketState = (next: OptionsMarketState) => history.update((current) => ({ ...current, options: next }));
  const [drawerState, setDrawerState] = useState<DrawerState>();
  const [drawerClosing, setDrawerClosing] = useState(false);
  const [notice, setNotice] = useState<OptionsFeedback>();
  const market = marketConfigs[pairId];
  const expiration = getExpiration(expirationId);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Invalidate wallet-specific drawer state when the external wallet session changes.
    setDrawerState(undefined);
    setDrawerClosing(false);
  }, [address, isAuthenticated]);

  const strikes = useMemo(() => {
    const prices = new Set(market.strikes);
    for (const order of marketState.orders) {
      if (order.pairId === pairId && order.expirationId === expirationId && isOrderActive(order, now)) {
        prices.add(order.strike);
      }
    }
    return [...prices].sort((a, b) => a - b);
  }, [market, marketState.orders, pairId, expirationId, now]);

  const markerIndex = strikes.findIndex(strike => strike > market.currentPrice);
  const currentPrice = `${formatOptionsPrice(market.currentPrice, market.base)} ${market.quote}`;
  const markerLabel = `Current price: ${currentPrice}`;

  const drawerContract = useMemo<OptionDrawerContract | null>(() => {
    if (!drawerState) return null;
    const selectedMarket = marketConfigs[drawerState.pairId];
    const selectedExpiration = getExpiration(drawerState.expirationId);
    const quote = buildTheoreticalQuote(selectedMarket, drawerState.strike, drawerState.side, drawerState.expirationId);
    return {
      pairId: drawerState.pairId,
      base: selectedMarket.base,
      quote: selectedMarket.quote,
      currentPrice: selectedMarket.currentPrice,
      strike: drawerState.strike,
      iv: quote.iv,
      side: drawerState.side,
      expirationId: drawerState.expirationId,
      expirationLabel: selectedExpiration.fullLabel,
      timeRemaining: selectedExpiration.timeRemaining,
      contractSize: selectedMarket.contractSize,
      availableBaseBalance: availableWalletBalance(marketState.orders, selectedMarket.base, drawerState.replaceOrderId, balances),
      availableQuoteBalance: availableWalletBalance(marketState.orders, selectedMarket.quote, drawerState.replaceOrderId, balances),
    };
  }, [balances, drawerState, marketState.orders]);

  function makeRequestKey(prefix: string) {
    // eslint-disable-next-line react-hooks/purity -- Drawer interactions version their draft at the time of the event.
    return `${prefix}-${marketState.sequence}-${Date.now()}`;
  }

  function showDrawer(next: DrawerState) {
    setDrawerClosing(false);
    setDrawerState(next);
  }

  function selectMarketAction(bestOrder: OptionOrder) {
    showDrawer({
      source: "chain",
      action: bestOrder.orderSide === "buy" ? "sell" : "buy",
      intent: "take",
      targetOrderId: bestOrder.id,
      initialPremium: bestOrder.limitPremium,
      initialQuantity: bestOrder.remainingQuantity,
      requestKey: makeRequestKey("chain"),
      pairId: bestOrder.pairId,
      side: bestOrder.optionSide,
      strike: bestOrder.strike,
      expirationId: bestOrder.expirationId,
    });
  }

  function openCreateOrder(action: OrderSide = "buy", side: OptionSide = "call", strike = recommendedStrike(market)) {
    showDrawer({
      source: "create",
      action,
      intent: "limit",
      requestKey: makeRequestKey("create"),
      pairId,
      side,
      strike,
      expirationId,
    });
  }

  function changeDrawerAction(action: OptionOrderMode, strike?: number) {
    setDrawerState((current) => {
      if (!current) return current;
      if (current.source === "position" || current.source === "adjust") return current;
      if (current.source !== "chain") {
        return {
          ...current,
          action,
          strike: strike ?? current.strike,
          intent: current.source === "counter" ? "counter" : "limit",
          requestKey: makeRequestKey("compose-side"),
        };
      }
      const available = availableOrdersForAction(marketState.orders, {
        pairId: current.pairId,
        optionSide: current.side,
        strike: current.strike,
        expirationId: current.expirationId,
        orderSide: action,
      }, { includeOwn: true });
      if (!available.length) return current;
      const best = available.find(order => order.limitPremium === available[0].limitPremium && order.owner !== CURRENT_USER) ?? available[0];
      return {
        ...current,
        action,
        strike: strike ?? current.strike,
        intent: "take",
        targetOrderId: best.id,
        initialPremium: best.limitPremium,
        initialQuantity: best.remainingQuantity,
        requestKey: makeRequestKey("side"),
      };
    });
  }

  function changeDrawerConfiguration(change: OptionDrawerConfiguration) {
    setDrawerState((current) => {
      if (!current) return current;
      const nextPairId = change.pairId ?? current.pairId;
      const nextMarket = marketConfigs[nextPairId];
      const nextStrike = change.strike ?? (change.pairId
        ? recommendedStrike(nextMarket)
        : current.strike);
      return {
        ...current,
        ...change,
        pairId: nextPairId,
        strike: nextStrike,
        intent: "limit",
        targetOrderId: undefined,
        initialPremium: undefined,
        requestKey: makeRequestKey("configure"),
      };
    });
  }

  function changePair(nextPairId: AssetPairId) {
    setDrawerClosing(false);
    setPairId(nextPairId);
    setDrawerState(undefined);
  }

  function changeExpiration(nextExpirationId: ExpirationId) {
    setDrawerClosing(false);
    setExpirationId(nextExpirationId);
    setDrawerState(undefined);
  }

  function handleSubmit(draft: OrderDraft, replaceOrderId?: string): SubmissionResult {
    if (history.status !== "ready") return { state: marketState, ok: false, filledQuantity: 0, remainingQuantity: draft.quantity, message: "History is unavailable. Please retry before placing an order." };
    if (draft.closePositionId) {
      const result = closeOptionPosition(marketState, draft.closePositionId, draft.limitPremium, draft.quantity);
      if (result.ok && !setMarketState(result.state)) return { ...result, ok: false, message: "Activity could not be saved. Retry loading history before continuing." };
      if (result.ok) void refreshBalances();
      return result;
    }
    const workingState = replaceOrderId
      ? cancelOptionOrder(marketState, replaceOrderId)
      : marketState;
    const result = submitOptionOrder(workingState, draft, balances);
    if (result.ok && !setMarketState(result.state)) return { ...result, ok: false, message: "Activity could not be saved. Retry loading history before continuing." };
    if (!result.ok) return { ...result, state: marketState };
    void refreshBalances();
    return result;
  }

  function cancelOrder(orderId: string) {
    const next = cancelOptionOrder(marketState, orderId);
    if (setMarketState(next)) setNotice({ title: "Order cancelled", text: "The unused reservation is available again.", tone: "success" });
    else setNotice({ title: "Cancellation could not be saved", text: "Retry loading history before continuing.", tone: "error" });
  }

  function openAdjustment(order: OptionOrder) {
    showDrawer({
      source: "adjust",
      action: order.orderSide,
      intent: "limit",
      initialPremium: order.limitPremium,
      initialQuantity: order.remainingQuantity,
      replaceOrderId: order.id,
      requestKey: makeRequestKey("adjust"),
      pairId: order.pairId,
      side: order.optionSide,
      strike: order.strike,
      expirationId: order.expirationId,
    });
  }

  function openPositionClose(position: OptionPosition) {
    const action: OrderSide = position.direction === "long" ? "sell" : "buy";
    const available = availableOrdersForAction(marketState.orders, {
      pairId: position.pairId,
      optionSide: position.optionSide,
      strike: position.strike,
      expirationId: position.expirationId,
      orderSide: action,
    });
    const selectedMarket = marketConfigs[position.pairId];
    const theoretical = buildTheoreticalQuote(selectedMarket, position.strike, position.optionSide, position.expirationId);
    showDrawer({
      source: "position",
      action,
      intent: "take",
      targetOrderId: available[0]?.id,
      initialPremium: available[0]?.limitPremium ?? (action === "buy" ? theoretical.ask : theoretical.bid),
      initialQuantity: position.quantity,
      maximumQuantity: position.quantity,
      positionId: position.id,
      requestKey: makeRequestKey("position"),
      pairId: position.pairId,
      side: position.optionSide,
      strike: position.strike,
      expirationId: position.expirationId,
    });
  }

  const closeDrawer = useCallback(() => {
    setDrawerClosing(true);
  }, []);

  const finishDrawerClose = useCallback(() => {
    setDrawerState(undefined);
    setDrawerClosing(false);
  }, []);
  const isSelected = (action: OrderSide, side: OptionSide, strike: number) => Boolean(
    drawerState?.source === "chain"
    && drawerState.action === action
    && drawerState.side === side
    && drawerState.strike === strike
    && drawerState.pairId === pairId
    && drawerState.expirationId === expirationId,
  );
  const drawerLevel = drawerState?.source === "chain" ? availableOrdersForAction(marketState.orders, {
    pairId: drawerState.pairId, optionSide: drawerState.side, strike: drawerState.strike,
    expirationId: drawerState.expirationId, orderSide: drawerState.action,
  }, { includeOwn: true, now }).filter(order => order.limitPremium === drawerState.initialPremium) : [];

  return (
    <>
      {history.status === "error" && (
        <OptionsInlineFeedback feedback={{ tone: "error", title: "Order history unavailable", text: "History could not be loaded or saved." }}>
          <button type="button" onClick={history.reload}>Retry</button>
        </OptionsInlineFeedback>
      )}
      <OptionsMarketHeader
        pair={<AssetPairSelector label="Underlying market" value={pairId} network="mainnet" onChange={changePair} />}
        priceLabel="Current price"
        price={`${market.base} - ${currentPrice}`}
      />
      <OptionsExpirySelector expiry={expiration} choices={optionExpirations} onChange={changeExpiration} />

      <OptionsOrderBookToolbar description="Automatic matching with price and time priority" createOrder={
        <button
          className={`trade-button trade-button--primary${!isAuthenticated ? " wallet-connect-button" : ""}`}
          type="button"
          disabled={isAuthenticated && balanceStatus !== "success"}
          onClick={() => isAuthenticated ? openCreateOrder() : void connect()}
        >
          {!isAuthenticated ? (isConnecting ? "Connecting…" : "Connect wallet") : balanceStatus === "loading" ? "Loading wallet…" : "Create order"}
        </button>
      } />

      <OptionsChain
        base={market.base}
        quote={market.quote}
        expiryLabel={expiration.fullLabel}
        markerIndex={markerIndex}
        markerLabel={markerLabel}
        rows={strikes.map(strike => {
          const sideQuotes = (side: OptionSide) => {
            const makeQuote = (action: OrderSide): ChainQuote | undefined => {
              const orders = availableOrdersForAction(marketState.orders, {
                pairId, optionSide: side, strike, expirationId, orderSide: action,
              }, { includeOwn: true, now });
              if (!orders.length) return;
              const level = orders.filter(order => order.limitPremium === orders[0].limitPremium);
              const maker = level.find(order => order.owner !== CURRENT_USER) ?? level[0];
              const quantity = level.reduce((sum, order) => sum + order.remainingQuantity * order.contractSize, 0);
              return {
                price: level[0].limitPremium / market.contractSize,
                size: formatOptionsQuantity(quantity),
                count: level.length,
                selected: isSelected(action, side, strike),
                own: maker.owner === CURRENT_USER,
                onSelect: () => selectMarketAction(maker),
              };
            };
            return { bid: makeQuote("sell"), ask: makeQuote("buy") };
          };
          return {
            key: String(strike), strike: formatOptionsStrike(strike, market.base),
            call: sideQuotes("call"), put: sideQuotes("put"),
            onCreate: (action, side) => openCreateOrder(action, side, strike),
          };
        })}
      />

      {isAuthenticated ? (
        <PreviewOrders state={marketState} onCancel={cancelOrder} onEdit={openAdjustment} onClosePosition={openPositionClose} />
      ) : (
        <WalletOrdersGate isConnecting={isConnecting} isReady={isReady} onConnect={() => void connect()} />
      )}

      <OptionDetailDrawer
        open={Boolean(drawerState) && !drawerClosing}
        closing={drawerClosing}
        contract={drawerContract}
        request={drawerState ?? null}
        orders={marketState.orders}
        orderChoices={drawerState?.targetOrderId && drawerLevel.length > 1 && drawerLevel.some(order => order.id === drawerState.targetOrderId) &&
          <OptionWholeOrderField value={drawerState.targetOrderId} onChange={id => {
            const order = drawerLevel.find(item => item.id === id);
            if (order) selectMarketAction(order);
          }}>
            {drawerLevel.map(order => <option key={order.id} value={order.id}>
              {order.id} · {formatOptionsTokenAmount(order.remainingQuantity * order.contractSize, market.base)} {market.base}
              {" · "}{formatOptionsTokenAmount(order.limitPremium * order.remainingQuantity, market.quote)} {market.quote}
              {order.owner === CURRENT_USER && " (yours)"}
            </option>)}
          </OptionWholeOrderField>}
        connected={isAuthenticated}
        walletReady={isReady && !isConnecting}
        balanceReady={balanceStatus === "success"}
        now={now}
        onConnect={() => void connect()}
        onActionChange={changeDrawerAction}
        onConfigurationChange={changeDrawerConfiguration}
        onSubmit={handleSubmit}
        onClose={closeDrawer}
        onExitComplete={finishDrawerClose}
      />
      {notice && <OptionsInlineFeedback feedback={notice} />}
    </>
  );
}
