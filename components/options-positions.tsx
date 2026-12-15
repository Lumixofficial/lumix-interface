"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import {
  formatOptionsPrice, formatOptionsQuantity, formatOptionsStrike, formatOptionsTokenAmount,
  formatSignedOptionsTokenAmount, formatUnitPremium,
} from "./financial-format";
import { Icon } from "./icon";
import { OptionPayoffChart } from "./option-profit-simulation";
import { unitPremium } from "./options-book";
import {
  formatOptionsExpiry, optionsDisplayPrice, PRICE_SCALE, testnetOptionPayoff,
  type LedgerOrder, type LedgerPosition, type OptionsDeployment, type OptionsIndex, type OptionsMarket, type OptionsPair,
} from "./options-model";
import { STELLAR_NETWORKS } from "./stellar-network";

type Position = {
  id: string;
  base: string;
  quote: string;
  long: boolean;
  call: boolean;
  expiry: number;
  size: string;
  strike: number | bigint;
  premium: string;
  perUnit: number;
  collateral?: string;
  index?: number | bigint;
  indicativeTime?: string;
  pnl?: number | bigint;
  quoteScale?: number;
  payoff?: { strike: number; breakEven?: number; pnlAtPrice: (price: number) => number };
  match?: ReactNode;
  counterparty?: string;
  action?: ReactNode;
};

const columns = ["Option", "Side", "Size", "Entry Price", "Break-even", "Est. P&L at Expiry", "Time Left", "Details"];
const orderColumns = ["Option", "Side", "Size", "Order Price", "Total Premium", "Status", "Time Left", "Actions"];
const historyColumns = ["Option", "Side", "Size", "Price", "Total Premium", "Status", "Settlement", "Details"];
const expiryDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const moneynessLabels = { ITM: "In the money", ATM: "At the money", OTM: "Out of the money" };

function timeLeft(seconds: number) {
  if (seconds >= 86400) return Math.floor(seconds / 86400) + "d " + Math.floor(seconds % 86400 / 3600) + "h";
  if (seconds >= 3600) return Math.floor(seconds / 3600) + "h " + Math.floor(seconds % 3600 / 60) + "m";
  return Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}

function useLedgerClock(market: OptionsMarket | undefined, active: boolean) {
  const [clock, setClock] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setClock(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return Math.max(clock, market?.now ?? 0);
}

function OptionIdentity({ name, expiry }: { name: string; expiry: number }) {
  return <td data-label="Option"><div className="options-order-identity">
    <strong title={name}>{name}</strong>
    <small><time dateTime={new Date(expiry * 1000).toISOString()} title={formatOptionsExpiry(expiry)}>
      {expiryDate.format(expiry * 1000)}
    </time></small>
  </div></td>;
}

function ExpandableRow({ label, children, details }: { label: string; children: ReactNode; details: ReactNode }) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [mounted, setMounted] = useState(false);
  function toggle() {
    setMounted(!expanded || !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    setExpanded(value => !value);
  }
  return <>
    <tr className="position-row" data-expanded={expanded} onClick={toggle}>
      {children}
      <td><button className="position-toggle" type="button" aria-expanded={expanded} aria-controls={panelId}
        aria-label={`Details for ${label}`}><Icon name="chevron-down" size={20} /></button></td>
    </tr>
    <tr className="position-expansion" aria-hidden={!expanded}>
      <td colSpan={columns.length}>
        <div id={panelId} className="position-collapse" data-expanded={expanded} inert={!expanded}
          onTransitionEnd={event => {
            if (event.target === event.currentTarget && !expanded) setMounted(false);
          }}>
          <div>{mounted && details}</div>
        </div>
      </td>
    </tr>
  </>;
}

function PositionRow({ position, now, priceLoading }: { position: Position; now: number; priceLoading: boolean }) {
  const { id, base, quote, long, call, expiry, strike, payoff, premium } = position;
  const expired = expiry <= now;
  const index = expired ? undefined : position.index;
  const pnl = expired ? undefined : position.pnl;
  const loading = priceLoading && !expired;
  const spot = typeof index === "bigint" ? Number(index) / Number(PRICE_SCALE) : index;
  const moneyness = index === undefined ? undefined : index === strike ? "ATM" : (index > strike) === call ? "ITM" : "OTM";
  const price = (value?: bigint | number) => value === undefined ? "—" : formatOptionsPrice(value, base) + " " + quote;
  const result = typeof pnl === "bigint"
    ? (pnl > 0 ? "+" : "") + formatOptionsTokenAmount(pnl, quote, position.quoteScale)
    : pnl === undefined ? undefined : formatSignedOptionsTokenAmount(pnl, quote);
  const name = base + " " + formatOptionsStrike(strike, base) + (call ? " Call" : " Put");
  const iso = new Date(expiry * 1000).toISOString();
  const indicative = !expired && position.indicativeTime;
  const details = <div className="position-panel">
    <section>
      <h3>Position details</h3>
      <dl>
        <div><dt>Position ID</dt><dd>{id}</dd></div>
        <div><dt>Total premium</dt><dd>{premium}</dd></div>
        <div><dt>Locked collateral</dt><dd>{position.collateral ?? "—"}</dd></div>
        <div><dt>Moneyness</dt><dd>{moneyness ? <abbr title={moneynessLabels[moneyness]}>{moneyness}</abbr> : "—"}</dd></div>
        <div><dt>Expiration</dt><dd><time dateTime={iso}>{formatOptionsExpiry(expiry)}</time></dd></div>
        {position.counterparty && <div><dt>Counterparty</dt><dd>{position.counterparty}</dd></div>}
        {position.match && <div><dt>Matching transaction</dt><dd>{position.match}</dd></div>}
      </dl>
      {position.action}
    </section>
    <section>
      <h3>Payoff at expiration <span>P&amp;L in {quote}</span></h3>
      {payoff ? <OptionPayoffChart base={base} quote={quote} side={call ? "call" : "put"} mode={long ? "buy" : "sell"}
        currentPrice={spot} priceTitle={indicative || undefined} payoff={payoff} /> : <p>Payoff unavailable for this market.</p>}
    </section>
  </div>;

  return <ExpandableRow label={`${name}, position ${id}`} details={details}>
    <OptionIdentity name={name} expiry={expiry} />
    <td data-label="Side"><span className={"option-order-side option-order-side--" + (long ? "buy" : "sell")}>{long ? "Long" : "Short"}</span></td>
    <td data-label="Size" className="is-numeric">{position.size}</td>
    <td data-label="Entry Price" className="is-numeric">{formatUnitPremium(position.perUnit)} {quote}</td>
    <td data-label="Break-even" className="is-numeric">{price(payoff?.breakEven)}</td>
    <td data-label="Est. P&L at Expiry" className="is-numeric">
      {loading ? <Placeholder /> : pnl === undefined ? "—" : <>
        <strong className={pnl > 0 ? "trade-positive" : pnl < 0 ? "trade-negative" : ""}>{result} {quote}</strong>
        {indicative && <span className="position-indicative" tabIndex={0} role="note" aria-label={indicative}>
          Indicative<span role="tooltip">{indicative}</span>
        </span>}
      </>}
    </td>
    <td data-label="Time Left" className="position-countdown">{expired ? "Awaiting settlement" : timeLeft(expiry - now)}</td>
  </ExpandableRow>;
}

function Placeholder() {
  return <span aria-hidden="true" className="trade-skeleton position-placeholder" />;
}

export function OptionsPositions({ positions, now, loading = false, priceLoading = false, notice, preview = false }: {
  positions: Position[]; now: number; loading?: boolean; priceLoading?: boolean; notice?: string; preview?: boolean;
}) {
  const explanation = preview
    ? "At the preview price, including the entry premium and trade fee. This is a simulated expiry outcome."
    : "Estimated outcome if the option expires at the displayed price. Long P&L equals payout minus premium. Short P&L is the reverse. Excludes network fees and changes in collateral value.";
  if (!loading && !positions.length) return <div className="options-orders-empty"><strong>{notice || "No open positions"}</strong></div>;
  return <>
    <div className="trade-table-wrap options-orders-table-wrap">
      <table className="trade-table options-orders-table position-table" aria-busy={loading}>
        <caption className="trade-sr-only">Your open option positions</caption>
        <thead><tr>{columns.map(label => <th scope="col" key={label}>{label}
          {label === "Est. P&L at Expiry" && <span className="position-info" tabIndex={0} role="note" aria-label={explanation}>
            <Icon name="info" size={14} /><span role="tooltip">{explanation}</span>
          </span>}
        </th>)}</tr></thead>
        <tbody>
          {loading ? <tr className="position-row" aria-hidden="true">{columns.map(label =>
            <td key={label} data-label={label}><Placeholder /></td>)}</tr> :
            positions.map(position => <PositionRow key={position.id} position={position} now={now} priceLoading={priceLoading} />)}
        </tbody>
      </table>
    </div>
    {!loading && notice && <p className="position-notice">{notice}</p>}
  </>;
}

function MatchLink({ contractId, id, ledger }: { contractId: string; id: number; ledger: number }) {
  const [hash, setHash] = useState<string>();
  useEffect(() => {
    let active = true;
    void import("./options-contract").then(api => api.readPositionMatch(api.optionsRpc("testnet"), contractId, id, ledger))
      .catch(() => undefined).then(value => { if (active) setHash(value ?? ""); });
    return () => { active = false; };
  }, [contractId, id, ledger]);
  if (hash === undefined) return <Placeholder />;
  return hash ? <a href={STELLAR_NETWORKS.testnet.explorerBaseUrl + "/tx/" + hash} target="_blank" rel="noreferrer">
    View transaction <Icon name="external" size={14} /></a> : "—";
}

type LedgerProps = {
  deployment: OptionsDeployment; market?: OptionsMarket; pair?: OptionsPair; pending: boolean;
  onSettle: (position: LedgerPosition) => void;
};

function Settlement({ deployment, market, pair, pending, position, onSettle }: LedgerProps & { position: LedgerPosition }) {
  const [state, setState] = useState<"checking" | "ready" | "waiting" | "unavailable">("checking");
  const ready = state === "ready";
  useEffect(() => {
    if (!market || !pair || market.now < position.expiry || ready) return;
    let active = true;
    void import("./options-contract").then(api =>
      api.checkOptionsSettlement(api.optionsRpc("testnet"), deployment, market, position, pair)
    ).then(() => { if (active) setState("ready"); }).catch(error => {
      if (active) setState(error instanceof Error && error.message.startsWith("Waiting for Chainlink") ? "waiting" : "unavailable");
    });
    return () => { active = false; };
  }, [deployment, market, pair, position, ready]);
  return ready ? <button className="trade-button trade-button--secondary" type="button" disabled={pending}
    onClick={() => onSettle(position)}>Settle #{position.id}</button> : <p>
    {state === "unavailable" ? "Settlement data unavailable." : state === "checking" ? "Checking settlement availability…" : "Waiting for the expiry observation."}
  </p>;
}

type MarketUnits = {
  owner?: string; base: string; quote: string; baseScale: number; quoteScale: number;
};

export function TestnetOrders({ records, history, owner, market, base, quote, baseScale, quoteScale, contractId, pending, onCancel }:
  MarketUnits & {
    records: (LedgerOrder | LedgerPosition)[]; history: boolean; market?: OptionsMarket; contractId: string;
    pending: boolean; onCancel: (id: number) => void;
  }) {
  const now = useLedgerClock(market, !history);
  const headers = history ? historyColumns : orderColumns;
  const positions = new Map(market?.positions.map(position => [position.id, position]));
  return <div className="trade-table-wrap options-orders-table-wrap" key={headers[3]}>
    <table className="trade-table options-orders-table position-table">
      <caption className="trade-sr-only">{history ? "Option history" : "Unfilled orders"}</caption>
      <thead><tr>{headers.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
      <tbody>{records.map(record => {
        const order = "trader" in record;
        const key = (order ? "Order #" : "Position #") + record.id;
        const name = `${base} ${formatOptionsStrike(record.strike, base)} ${record.kind}`;
        const buy = order ? record.side === "Buy" : record.buyer === owner;
        // A crossing order executes at the older order's price. Its own limit may differ.
        const execution = record.status === "Matched" && record.positionId !== undefined
          ? positions.get(record.positionId) : undefined;
        const terms = record.status === "Matched" ? execution : record;
        const expired = record.expiry <= now;
        const tone = record.status === "Open" && !expired ? "open" :
          record.status === "Cancelled" || record.status === "Open" ? "cancelled" : "filled";
        const status = record.status === "Open" ? (expired ? "Expired" : "Waiting for match") : record.status;
        const cells = <>
          <OptionIdentity name={name} expiry={record.expiry} />
          <td data-label="Side"><span className={`option-order-side option-order-side--${buy ? "buy" : "sell"}`}>
            {order ? (buy ? "Buy" : "Sell") : (buy ? "Long" : "Short")}
          </span></td>
          <td className="is-numeric" data-label="Size">{formatOptionsQuantity(record.amount, baseScale)} {base}</td>
          <td className="is-numeric" data-label={headers[3]}>
            {terms ? formatUnitPremium(unitPremium(terms, baseScale, quoteScale)) + " " + quote : "—"}
          </td>
          <td className="is-numeric" data-label="Total Premium">
            {terms ? formatOptionsTokenAmount(terms.premium, quote, quoteScale) + " " + quote : "—"}
          </td>
          <td data-label="Status"><span className={`option-order-status option-order-status--${tone}`}>{status}</span></td>
        </>;
        if (!history) return <tr key={key}>
          {cells}
          <td className="position-countdown" data-label="Time Left">{expired ? "—" : timeLeft(record.expiry - now)}</td>
          <td className="options-order-actions">
            {order && record.status === "Open" && <button className="is-negative" type="button" disabled={pending}
              onClick={() => onCancel(record.id)}>Cancel #{record.id}</button>}
          </td>
        </tr>;

        const settled = !order && record.status === "Settled";
        const call = record.kind === "Call";
        const payout = settled && formatOptionsTokenAmount(buy ? record.buyerPayout : record.sellerPayout,
          call ? base : quote, call ? baseScale : quoteScale) + " " + (call ? base : quote);
        const details = <dl className="option-history-details">
          <div><dt>{order ? "Order ID" : "Position ID"}</dt><dd>#{record.id}</dd></div>
          <div><dt>Expiration</dt><dd>{formatOptionsExpiry(record.expiry)}</dd></div>
          {order && record.positionId !== undefined && <div><dt>Position ID</dt><dd>#{record.positionId}</dd></div>}
          {record.status === "Matched" && <div><dt>Limit Price</dt><dd>
            {formatUnitPremium(unitPremium(record, baseScale, quoteScale))} {quote}
          </dd></div>}
          {settled && <div><dt>Settlement payout</dt> <dd>{payout}</dd></div>}
          {execution?.status === "Open" && execution.matchLedger && <div><dt>Matching transaction</dt><dd>
            <MatchLink contractId={contractId} id={execution.id} ledger={execution.matchLedger} />
          </dd></div>}
        </dl>;
        return <ExpandableRow key={key} label={`${name}, ${key}`} details={details}>
          {cells}
          <td className="is-numeric" data-label="Settlement">
            {settled ? formatOptionsPrice(record.settlementPrice, base) + " " + quote : "—"}
          </td>
        </ExpandableRow>;
      })}</tbody>
    </table>
  </div>;
}

export function TestnetPositions({ positions, owner, base, quote, baseScale, quoteScale, supported, index, loading, priceLoading, error, ...ledger }: LedgerProps & MarketUnits & {
  positions: LedgerPosition[]; supported: boolean; index?: OptionsIndex; loading: boolean; priceLoading: boolean; error: boolean;
}) {
  const now = useLedgerClock(ledger.market, positions.length > 0);
  const price = supported ? optionsDisplayPrice(index, now) : undefined;
  const current = price?.value;
  const indicativeTime = price && (price.indicative || error)
    ? `Indicative at ${formatOptionsPrice(price.value, base)} ${quote} · Oldest Chainlink observation ${formatOptionsExpiry(price.updated)}`
    : undefined;
  const notice = error ? "Positions could not be refreshed." : !supported && positions.length ? "Token precision unavailable." : undefined;

  return <OptionsPositions now={now} loading={loading} priceLoading={priceLoading} notice={notice}
    positions={positions.map(position => {
      const { id, amount, premium, collateral, expiry, strike, kind, matchLedger } = position;
      const call = kind === "Call";
      const long = position.buyer === owner;
      const payoff = supported ? testnetOptionPayoff({ ...position, side: long ? "Buy" : "Sell" }, quoteScale) : undefined;
      const net = current && payoff && expiry > now ? payoff.pnlAtIndex(current) : undefined;
      const chart = payoff && {
        strike: payoff.strike, breakEven: payoff.breakEven,
        pnlAtPrice: (price: number) => {
          const scaled = current !== undefined && price === Number(current) / Number(PRICE_SCALE)
            ? current : BigInt(Math.max(1, Math.round(price * Number(PRICE_SCALE))));
          return Number(payoff.pnlAtIndex(scaled)) / 10 ** quoteScale;
        },
      };
      return {
        id: "#" + id, base, quote, call, long, expiry, strike, payoff: chart, index: current,
        size: formatOptionsQuantity(amount, baseScale) + " " + base,
        premium: formatOptionsTokenAmount(premium, quote, quoteScale) + " " + quote,
        perUnit: unitPremium(position, baseScale, quoteScale),
        collateral: formatOptionsTokenAmount(collateral, call ? base : quote, call ? baseScale : quoteScale) + " " + (call ? base : quote),
        pnl: net, quoteScale, indicativeTime,
        match: matchLedger ? <MatchLink contractId={ledger.deployment.contractId} id={id} ledger={matchLedger} /> : "—",
        action: !error && ledger.market && expiry <= ledger.market.now && <Settlement {...ledger} position={position} />,
      };
    })} />;
}
