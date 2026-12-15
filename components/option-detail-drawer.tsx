"use client";

import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type FormEventHandler,
  type ReactNode,
  type RefObject,
  type TransitionEvent as ReactTransitionEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AssetDropdown } from "./asset-dropdown";
import { AssetPairSelector, type AssetPairId } from "./asset-pair-selector";
import {
  formatOptionsDecimal,
  formatOptionsEstimate,
  formatOptionsGreek,
  formatOptionsStrike,
  formatUnitPremium,
  optionsStrikeDigits,
  formatOptionsTokenAmount,
  formatInteger,
} from "./financial-format";
import { OptionsInlineFeedback, type OptionsFeedback } from "./options-feedback";
import { Icon } from "./icon";
import { OptionProfitSimulation } from "./option-profit-simulation";
import { OptionsExpiryCalendar } from "./options-expiry-calendar";
import {
  CURRENT_USER,
  DEFAULT_OPTION_TIME_IN_FORCE,
  PROTOCOL_FEE_RATE,
  availableOrdersForAction,
  buildTheoreticalQuote,
  matchingOrdersAtPremium,
  marketConfigs,
  optionExpirations,
  validateOptionStrike,
  type ExpirationId,
  type MarketConfig,
  type OptionOrder,
  type OptionSide,
  type OptionTimeInForce,
  type OrderDraft,
  type OrderIntent,
  type OrderSide,
  type SubmissionResult,
} from "./options-market";
import { useAccessibleOverlay } from "./use-accessible-overlay";

export type OptionContractSide = OptionSide;
export type OptionOrderMode = OrderSide;

export type OptionDrawerRequest = {
  source: "chain" | "create" | "counter" | "adjust" | "position";
  action: OrderSide;
  intent: OrderIntent;
  targetOrderId?: string;
  initialPremium?: number;
  initialQuantity?: number;
  maximumQuantity?: number;
  positionId?: string;
  replaceOrderId?: string;
  requestKey: string;
};

export type OptionDrawerContract = {
  pairId: AssetPairId;
  base: string;
  quote: string;
  currentPrice: number;
  strike: number;
  iv: number;
  side: OptionContractSide;
  expirationId: ExpirationId;
  expirationLabel: string;
  timeRemaining: string;
  contractSize: number;
  availableBaseBalance: number;
  availableQuoteBalance: number;
};

export type OptionDrawerConfiguration = {
  pairId?: AssetPairId;
  side?: OptionSide;
  strike?: number;
  expirationId?: ExpirationId;
};

type OptionDrawerTab = "trade" | "greeks";
type OptionTradeView = "summary" | "profit";
type PremiumAdjustment = -0.15 | 0 | 0.15;
type GreekMetric = {
  name: string;
  symbol: string;
  description: string;
  exposure: number;
};

const protocolFeeRate = PROTOCOL_FEE_RATE;

const formatAssetAmount = (value: number, asset: string) =>
  `${formatOptionsTokenAmount(value, asset)} ${asset}`;

function exceedsAvailable(required: number, available: number) {
  const tolerance = Math.max(1e-9, Math.abs(available) * 1e-10);
  return required - available > tolerance;
}

export function payoffAtPrice(
  underlyingPrice: number,
  strike: number,
  side: OptionContractSide,
  mode: OptionOrderMode,
  underlyingQuantity: number,
  totalPremium: number,
  protocolFee: number,
) {
  const intrinsic = side === "call"
    ? Math.max(underlyingPrice - strike, 0) * underlyingQuantity
    : Math.max(strike - underlyingPrice, 0) * underlyingQuantity;
  return mode === "buy"
    ? intrinsic - totalPremium - protocolFee
    : totalPremium - protocolFee - intrinsic;
}

function affordableContractQuantity(contract: OptionDrawerContract, mode: OptionOrderMode, price: number) {
  const affordable = mode === "buy"
    ? price > 0 ? contract.availableQuoteBalance / (price * (1 + protocolFeeRate)) : 0
    : contract.side === "call"
      ? contract.availableBaseBalance / contract.contractSize
      : contract.availableQuoteBalance / (contract.strike * contract.contractSize);
  if (!Number.isFinite(affordable) || affordable < 1) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(affordable + 1e-9));
}

function normalCdf(value: number) {
  const sign = value < 0 ? -1 : 1;
  const x = Math.abs(value) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * x);
  const coefficients = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];
  const polynomial = coefficients.reduceRight((result, coefficient) => (result + coefficient) * t, 0);
  const erf = sign * (1 - polynomial * Math.exp(-x * x));
  return 0.5 * (1 + erf);
}

function buildGreekMetrics(
  contract: OptionDrawerContract,
  mode: OptionOrderMode,
  amount: number,
): GreekMetric[] {
  const daysRemaining = Math.max(1, Number.parseFloat(contract.timeRemaining) || 1);
  const time = daysRemaining / 365;
  const volatility = Math.max(0.01, contract.iv / 100);
  const rate = 0.04;
  const sqrtTime = Math.sqrt(time);
  const d1 = (
    Math.log(Math.max(contract.currentPrice, 1e-8) / Math.max(contract.strike, 1e-8))
    + (rate + volatility * volatility / 2) * time
  ) / (volatility * sqrtTime);
  const d2 = d1 - volatility * sqrtTime;
  const density = Math.exp(-(d1 * d1) / 2) / Math.sqrt(2 * Math.PI);
  const discount = Math.exp(-rate * time);
  const isCall = contract.side === "call";
  const direction = mode === "buy" ? 1 : -1;
  const contractScale = contract.contractSize * direction;
  const delta = (isCall ? normalCdf(d1) : normalCdf(d1) - 1) * contractScale;
  const gamma = density / (contract.currentPrice * volatility * sqrtTime) * contractScale;
  const thetaBase = -(contract.currentPrice * density * volatility) / (2 * sqrtTime);
  const thetaRate = isCall
    ? -rate * contract.strike * discount * normalCdf(d2)
    : rate * contract.strike * discount * normalCdf(-d2);
  const theta = ((thetaBase + thetaRate) / 365) * contractScale;
  const vega = (contract.currentPrice * density * sqrtTime / 100) * contractScale;
  const rho = (
    isCall
      ? contract.strike * time * discount * normalCdf(d2) / 100
      : -contract.strike * time * discount * normalCdf(-d2) / 100
  ) * contractScale;
  const safeAmount = Math.max(0, amount);
  const metrics = [
    { name: "Delta", symbol: "Δ", description: "Price sensitivity", value: delta },
    { name: "Gamma", symbol: "Γ", description: "Delta curvature", value: gamma },
    { name: "Theta", symbol: "Θ", description: "Daily time decay", value: theta },
    { name: "Vega", symbol: "ν", description: "Volatility sensitivity", value: vega },
    { name: "Rho", symbol: "ρ", description: "Rate sensitivity", value: rho },
  ];
  return metrics.map(({ value, ...metric }) => ({
    ...metric,
    exposure: value * safeAmount,
  }));
}

function OptionGreeksPanel({
  contract,
  mode,
  amount,
}: {
  contract: OptionDrawerContract;
  mode: OptionOrderMode;
  amount: number;
}) {
  const metrics = buildGreekMetrics(contract, mode, amount);
  return (
    <section className="option-greeks-panel" aria-labelledby="option-greeks-title">
      <div className="option-section-heading">
        <div>
          <h3 id="option-greeks-title">Position Greeks</h3>
          <p>{mode === "buy" ? "Buy" : "Sell"}: {formatInteger(Math.max(0, amount))} {amount === 1 ? "option" : "options"}</p>
        </div>
        <span>Illustrative exposure</span>
      </div>
      <div className="option-greeks-table-wrap">
        <table className="option-greeks-table">
          <caption className="trade-sr-only">Position Greek exposure for the selected option size</caption>
          <tbody>
            {metrics.map((metric) => (
              <tr key={metric.name}>
                <th scope="row">
                  <span>{metric.name} <i>{metric.symbol}</i></span>
                  <small>{metric.description}</small>
                </th>
                <td>{formatOptionsGreek(metric.exposure)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function parsePremium(value: string) {
  const parsed = Number(value.replaceAll(",", "").trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

type DecimalInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: string;
  minimumDigits: number;
  onValueChange: (value: string) => void;
};

export function OptionDecimalInput({ value, minimumDigits, onValueChange, onBlur, ...props }: DecimalInputProps) {
  const [editing, setEditing] = useState(false);
  return <input {...props} inputMode="decimal"
    value={editing ? value : formatOptionsDecimal(value, minimumDigits)}
    onChange={event => {
      const input = event.currentTarget;
      const inserted = (event.nativeEvent as InputEvent).data;
      if (inserted?.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(input.value)) return;
      const next = input.value.replaceAll(",", "");
      if (!/^\d*(\.\d*)?$/.test(next)) return;
      // Wait until the first edit to ungroup, so focusing never resets the selection.
      if (input.value !== next) {
        const caret = input.value.slice(0, input.selectionStart ?? 0).replaceAll(",", "").length;
        input.value = next;
        input.setSelectionRange(caret, caret);
      }
      setEditing(true);
      onValueChange(next);
    }}
    onBlur={event => {
      setEditing(false);
      onBlur?.(event);
    }} />;
}

function validateStrikeInput(value: string, market: MarketConfig) {
  const normalized = value.trim().replace(/^\./, "0.");
  if (!normalized) return { strike: undefined, message: "Enter a strike price." };
  if (!/^\d+(?:\.\d*)?$/.test(normalized)) return { strike: undefined, message: "Enter a valid numeric strike price." };
  const fraction = normalized.split(".")[1] ?? "";
  if (fraction.length > market.strikePrecision) {
    return { strike: undefined, message: `Strike price supports up to ${market.strikePrecision} decimal places.` };
  }
  const strike = Number(normalized);
  const message = validateOptionStrike(market, strike);
  return { strike: message ? undefined : strike, message };
}

function CounterIcon({ kind }: { kind: "minus" | "plus" }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24"><path d={kind === "minus" ? "M5 12h14" : "M5 12h14M12 5v14"} /></svg>;
}

export function PremiumSelector({
  mode,
  quote,
  price = 0,
  adjustment = 0,
  baseLabel = "Calculated",
  marketLabel,
  disabled = false,
  onAdjustmentChange,
}: {
  mode: OptionOrderMode;
  quote: string;
  price?: number;
  adjustment?: PremiumAdjustment;
  baseLabel?: "Calculated" | "Current limit";
  marketLabel?: string;
  disabled?: boolean;
  onAdjustmentChange?: (adjustment: PremiumAdjustment) => void;
}) {
  const actionLabel = mode === "buy" ? "Buy" : "Sell";
  const stateLabel = adjustment === -0.15
    ? `15% below ${baseLabel.toLowerCase()}`
    : adjustment === 0.15
      ? `15% above ${baseLabel.toLowerCase()}`
      : baseLabel;
  const decreaseLabel = adjustment === 0.15
    ? "Return premium to base price"
    : "Decrease premium to 15% below base";
  const increaseLabel = adjustment === -0.15
    ? "Return premium to base price"
    : "Increase premium to 15% above base";

  return (
    <section className="option-order-section option-premium-adjustment" aria-labelledby="option-premium-adjustment-title">
      <div className="option-section-heading">
        <h3 id="option-premium-adjustment-title">{actionLabel} premium</h3>
        {marketLabel && <span className="option-premium-availability" aria-live="polite">{marketLabel}</span>}
      </div>
      <div className="option-premium-adjustment-stepper" role="group" aria-label={`${actionLabel} premium adjustment`}>
        <button
          type="button"
          aria-label={decreaseLabel}
          disabled={adjustment === -0.15 || disabled || !onAdjustmentChange}
          onClick={() => onAdjustmentChange?.(adjustment === 0.15 ? 0 : -0.15)}
        >
          −15%
        </button>
        <output
          className="option-premium-base"
          aria-live="polite"
          aria-atomic="true"
        >
          <strong>{formatAssetAmount(price, quote)}</strong>
          <span>{stateLabel}</span>
        </output>
        <button
          type="button"
          aria-label={increaseLabel}
          disabled={adjustment === 0.15 || disabled || !onAdjustmentChange}
          onClick={() => onAdjustmentChange?.(adjustment === -0.15 ? 0 : 0.15)}
        >
          +15%
        </button>
      </div>
    </section>
  );
}

export function OptionDrawerFrame({
  open, closing, onClose, onExitComplete, title, subtitle, side, headerExtra, scrollRef, children, footer,
  dismissOnOutside = true,
}: {
  open: boolean;
  closing: boolean;
  onClose: () => void;
  onExitComplete: () => void;
  title: ReactNode;
  subtitle: ReactNode;
  side: OptionSide;
  headerExtra?: ReactNode;
  scrollRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  footer: ReactNode;
  dismissOnOutside?: boolean;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [mounted, setMounted] = useState(false);
  const [compact, setCompact] = useState(false);
  const present = open || closing;

  // eslint-disable-next-line react-hooks/set-state-in-effect -- The portal must wait for the client document after SSR.
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!closing) return;
    // A hidden tab or an interrupted transition can suppress transitionend.
    const timer = window.setTimeout(onExitComplete, 300);
    return () => window.clearTimeout(timer);
  }, [closing, onExitComplete]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 47.9375rem)");
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useAccessibleOverlay(mounted && present && compact, onClose, drawerRef);

  useEffect(() => {
    if (!mounted || !present || compact) return;
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = window.requestAnimationFrame(() => closeButtonRef.current?.focus({ preventScroll: true }));
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", handleKeyDown);
      if (returnFocus?.isConnected) {
        window.requestAnimationFrame(() => returnFocus.focus());
      }
    };
  }, [compact, mounted, onClose, present]);

  useEffect(() => {
    if (!mounted || !present || compact || !dismissOnOutside) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (drawerRef.current?.contains(event.target)) return;
      if (event.target.closest(".option-quote-button, .asset-select-menu, .theme-toggle")) return;
      onClose();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [compact, dismissOnOutside, mounted, onClose, present]);

  if (!mounted || !present) return null;

  function handleDrawerTransitionEnd(event: ReactTransitionEvent<HTMLElement>) {
    if (!closing || event.target !== event.currentTarget || event.propertyName !== "transform") return;
    onExitComplete();
  }

  return createPortal(
    <div className="option-drawer-layer" data-entered={open} data-closing={closing}>
      <div className="option-drawer-scrim" aria-hidden="true" />
      <aside
        ref={drawerRef}
        className="option-detail-drawer"
        role="dialog"
        aria-modal={compact}
        aria-labelledby="option-detail-title"
        onTransitionEnd={handleDrawerTransitionEnd}
      >
        <header className="option-drawer-header">
          <div className="option-drawer-title-row">
            <div className="option-drawer-title-copy">
              <div className="option-drawer-contract-line">
                <h2 id="option-detail-title">{title}</h2>
                <span className={`trade-badge trade-badge--${side}`}>{side === "call" ? "Call" : "Put"}</span>
              </div>
              <p>{subtitle}</p>
            </div>
            <button ref={closeButtonRef} className="trade-icon-button option-drawer-close" type="button" aria-label="Close option details" onClick={onClose}>
              <Icon name="close" size={18} />
            </button>
          </div>
          {headerExtra}
        </header>

        <div ref={scrollRef} className="option-drawer-scroll">
          {children}
        </div>

        <footer className="option-drawer-action">
          {footer}
        </footer>
      </aside>
    </div>,
    document.body,
  );
}

export function OptionOrderSideToggle({ mode, disabled, unavailableSide, onChange }: {
  mode: OrderSide; disabled?: boolean; unavailableSide?: OrderSide; onChange: (side: OrderSide) => void;
}) {
  return (
    <div className="trade-segmented option-order-side-toggle" role="group" aria-label="Order side">
      <button type="button" aria-pressed={mode === "buy"} disabled={disabled || unavailableSide === "buy"} onClick={() => onChange("buy")}>Buy</button>
      <button type="button" aria-pressed={mode === "sell"} disabled={disabled || unavailableSide === "sell"} onClick={() => onChange("sell")}>Sell</button>
    </div>
  );
}

export type OptionsExpiryChoice<T extends string> = { id: T; label: string; title?: string };

export function OptionsExpiryButtons<T extends string>({ value, choices, className, label, disabled, onChange }: {
  value?: T;
  choices: ReadonlyArray<OptionsExpiryChoice<T>>;
  className: string;
  label: string;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className={"trade-segmented options-expiry-segments " + className} role="radiogroup" aria-label={label}>
      {choices.map(item => (
        <button type="button" role="radio" aria-checked={item.id === value} key={item.id}
          title={item.title} disabled={disabled} onClick={() => onChange(item.id)}>{item.label}</button>
      ))}
    </div>
  );
}

export function OptionContractBuilder({
  pair, side, onSideChange, strikeField, expiryControl, disabled,
}: {
  pair: ReactNode;
  side: OptionSide;
  onSideChange: (side: OptionSide) => void;
  strikeField: ReactNode;
  expiryControl: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className="option-order-section option-contract-builder">
      <div className="option-create-field"><span className="option-create-label">Asset pair</span>{pair}</div>
      <div className="trade-segmented option-builder-side" role="group" aria-label="Option type">
        <button type="button" aria-pressed={side === "call"} disabled={disabled} onClick={() => onSideChange("call")}>Call</button>
        <button type="button" aria-pressed={side === "put"} disabled={disabled} onClick={() => onSideChange("put")}>Put</button>
      </div>
      {strikeField}
      <div className="option-create-field"><span className="option-create-label">Option expiration</span>{expiryControl}</div>
    </div>
  );
}

export function OptionStrikeField({ quote, error, help, children }: {
  quote: string; error?: string; help?: string; children: ReactNode;
}) {
  return <>
    <label className="option-strike-field">
      <span>Strike price</span>
      <span className={"option-strike-input" + (error ? " is-error" : "")}>{children}<b>{quote}</b></span>
    </label>
    {(error || help) && <p id="option-strike-help" className={"option-field-help" + (error ? " is-error" : "")}>{error || help}</p>}
  </>;
}

export function OptionSettlementField({ label, asset, children }: { label: string; asset: string; children: ReactNode }) {
  return <label className="option-settlement-field">
    <span>{label}</span>
    <span className="option-settlement-value">{children}<b aria-hidden="true">{asset}</b></span>
  </label>;
}

const timeInForceChoices = {
  gtc: { label: "Good Till Cancelled (GTC)", description: "Active until filled, cancelled, or expired.", disabled: false },
  fok: { label: "Fill or Kill (FOK)", description: "Fill the entire order immediately or cancel it.", disabled: true },
  ioc: { label: "Immediate or Cancel (IOC)", description: "Fill the available amount immediately and cancel the rest.", disabled: true },
} satisfies Record<OptionTimeInForce, { label: string; description: string; disabled: boolean }>;

const timeInForceOptions = (Object.keys(timeInForceChoices) as OptionTimeInForce[]).map(value => {
  const { label, description, disabled } = timeInForceChoices[value];
  return {
    value, label: disabled ? label + " · Unavailable" : label, disabled,
    content: <span className="option-time-in-force-copy">
      <strong>{label}</strong><small>{description}{disabled && " Currently unavailable."}</small>
    </span>,
  };
});

export function OptionTimeInForceField({ value, onChange, disabled }: {
  value: OptionTimeInForce; onChange: (value: OptionTimeInForce) => void; disabled?: boolean;
}) {
  const id = useId();
  return <div className="option-create-field">
    <label htmlFor={id} className="option-create-label">Time in Force</label>
    <AssetDropdown id={id} label="Time in Force" value={value} onChange={onChange} disabled={disabled}
      options={timeInForceOptions} selectedContent={timeInForceChoices[value].label}
      className="options-pair-trigger options-pair-trigger--segmented" menuClassName="options-pair-menu options-time-in-force-menu"
      matchTriggerWidth optionHeight={76} />
  </div>;
}

export function OptionTimeInForceSummary({ value }: { value: OptionTimeInForce }) {
  return <div><dt>Time in force</dt><dd>{timeInForceChoices[value].label}</dd></div>;
}

export function OptionWholeOrderField({ value, onChange, disabled, children }: {
  value: string; onChange: (value: string) => void; disabled?: boolean; children: ReactNode;
}) {
  return <label className="option-settlement-field">
    <span>Whole order at this price</span>
    <span className="option-settlement-value">
      <select className="option-whole-order" value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
        {children}
      </select>
    </span>
  </label>;
}

export function FixedOptionPremium({ mode, asset, value }: { mode: OrderSide; asset: string; value: string }) {
  const label = mode === "buy" ? "Buy premium" : "Sell premium";
  return <section className="option-order-section option-fixed-premium">
    <OptionSettlementField label={label} asset={asset}>
      <input className="trade-number" aria-label={`${label} (${asset})`} value={value} readOnly />
    </OptionSettlementField>
  </section>;
}

export function OptionSizeSection({ size, onDecrease, onIncrease, children }: {
  size: ReactNode;
  onDecrease?: () => void;
  onIncrease?: () => void;
  children: ReactNode;
}) {
  return (
    <section className="option-order-section option-quantity-section" aria-labelledby="option-quantity-title">
      <div className="option-size-heading"><h3 id="option-quantity-title">Option Size</h3></div>
      <div className="option-contract-counter" role="group" aria-label="Option size">
        <button type="button" aria-label="Decrease option size" disabled={!onDecrease} onClick={onDecrease}><CounterIcon kind="minus" /></button>
        {size}
        <button type="button" aria-label="Increase option size" disabled={!onIncrease} onClick={onIncrease}><CounterIcon kind="plus" /></button>
      </div>
      {children}
    </section>
  );
}

export function OptionTradeInformationTabs({ tradeView, setTradeView }: {
  tradeView: OptionTradeView;
  setTradeView: (view: OptionTradeView) => void;
}) {
  return (
    <div className="trade-segmented option-trade-view-tabs" role="tablist" aria-label="Trade information">
      <button type="button" role="tab" aria-selected={tradeView === "summary"} aria-controls="option-order-summary-panel" onClick={() => setTradeView("summary")}>
        Order Summary
      </button>
      <button type="button" role="tab" aria-selected={tradeView === "profit"} aria-controls="option-profit-simulation-panel" onClick={() => setTradeView("profit")}>
        Profit Simulation
      </button>
    </div>
  );
}

export function OptionOrderSummary({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section id="option-order-summary-panel" className="option-trade-view-panel option-order-summary"
      role="tabpanel" aria-labelledby="option-summary-title">
      <h3 id="option-summary-title" className="option-summary-contract">{title}</h3>
      <dl className="option-summary-list">{children}</dl>
    </section>
  );
}

export function OptionOrderSubmit(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button className="trade-button trade-button--primary trade-button--lg trade-button--block" {...props} />;
}

export function OptionSelectedQuote({ mode, children }: { mode: OptionOrderMode; children: ReactNode }) {
  return <div className={`option-selected-quote option-selected-quote--${mode}`}>
    <span>Selected {mode === "buy" ? "Buy" : "Sell"}</span>
    <strong className="trade-number">{children}</strong>
  </div>;
}

export function OptionOrderDrawer({ children, footer, greeks, selectedQuote, activeTab, setActiveTab, onSubmit, ...frame }: Omit<
  Parameters<typeof OptionDrawerFrame>[0], "children" | "footer" | "headerExtra"
> & {
  children: ReactNode;
  footer: ReactNode;
  greeks: ReactNode;
  selectedQuote?: ReactNode;
  activeTab: OptionDrawerTab;
  setActiveTab: (tab: OptionDrawerTab) => void;
  onSubmit?: FormEventHandler<HTMLFormElement>;
}) {
  const panel = { id: "option-trade-panel", className: "option-trade-panel", role: "tabpanel" as const };
  return (
    <OptionDrawerFrame {...frame} footer={footer} headerExtra={<>
      {selectedQuote}
      <div className="trade-tabs option-drawer-tabs" role="tablist" aria-label="Option details">
        <button className={"trade-tab" + (activeTab === "trade" ? " is-active" : "")} type="button" role="tab"
          aria-selected={activeTab === "trade"} aria-controls="option-trade-panel" onClick={() => setActiveTab("trade")}>Trade</button>
        <button className={"trade-tab" + (activeTab === "greeks" ? " is-active" : "")} type="button" role="tab"
          aria-selected={activeTab === "greeks"} aria-controls="option-greeks-panel" onClick={() => setActiveTab("greeks")}>Greeks</button>
      </div>
    </>}>
      {activeTab === "trade" ? (
        onSubmit ? <form {...panel} onSubmit={onSubmit}>{children}</form> : <div {...panel}>{children}</div>
      ) : (
        <div id="option-greeks-panel" role="tabpanel">{greeks}</div>
      )}
    </OptionDrawerFrame>
  );
}

export function OptionDetailDrawer({
  open,
  closing,
  contract: suppliedContract,
  request,
  orders,
  orderChoices,
  connected,
  walletReady,
  balanceReady,
  now,
  onConnect,
  onActionChange,
  onConfigurationChange,
  onSubmit,
  onClose,
  onExitComplete,
}: {
  open: boolean;
  closing: boolean;
  contract: OptionDrawerContract | null;
  request: OptionDrawerRequest | null;
  orders: OptionOrder[];
  orderChoices?: ReactNode;
  connected: boolean;
  walletReady: boolean;
  balanceReady: boolean;
  now: number;
  onConnect: () => void;
  onActionChange: (mode: OptionOrderMode, strike?: number) => void;
  onConfigurationChange: (change: OptionDrawerConfiguration) => void;
  onSubmit: (draft: OrderDraft, replaceOrderId?: string) => SubmissionResult;
  onClose: () => void;
  onExitComplete: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [quantity, setQuantity] = useState(1);
  const [activeTab, setActiveTab] = useState<OptionDrawerTab>("trade");
  const [tradeView, setTradeView] = useState<OptionTradeView>("summary");
  const [premiumAdjustment, setPremiumAdjustment] = useState<PremiumAdjustment>(0);
  const [intent, setIntent] = useState<OrderIntent>("take");
  const [selectedOrderId, setSelectedOrderId] = useState<string>();
  const [premiumInput, setPremiumInput] = useState("");
  const [createPremiumInput, setCreatePremiumInput] = useState<string>();
  const [createAmount, setCreateAmount] = useState("");
  const [timeInForce, setTimeInForce] = useState<OptionTimeInForce>(DEFAULT_OPTION_TIME_IN_FORCE);
  const [strikeInput, setStrikeInput] = useState<string | null>(null);
  const [editableStrike, setEditableStrike] = useState<number | null>(null);
  const [submission, setSubmission] = useState<SubmissionResult>();
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [replaceOrderId, setReplaceOrderId] = useState<string>();
  const mode = request?.action ?? "buy";
  const isMarketDetail = request?.source === "chain";
  const isCreateMode = request?.source === "create";
  const isAdjustmentMode = request?.source === "adjust";
  const isPositionClose = request?.source === "position";
  const present = open || closing;

  useEffect(() => {
    if (!request) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset the custom premium when the draft closes, not when its terms change.
      setCreatePremiumInput(undefined);
      setCreateAmount("");
      setTimeInForce(DEFAULT_OPTION_TIME_IN_FORCE);
      return;
    }
    if (!open || !suppliedContract) return;
    const target = request.targetOrderId ? orders.find((order) => order.id === request.targetOrderId) : undefined;
    const defaultPremium = request.initialPremium ?? target?.limitPremium;
    setActiveTab("trade");
    setTradeView("summary");
    setPremiumAdjustment(0);
    setIntent(request.intent);
    setSelectedOrderId(request.targetOrderId);
    setPremiumInput(defaultPremium === undefined ? "" : String(defaultPremium));
    setStrikeInput(String(suppliedContract.strike));
    setEditableStrike(suppliedContract.strike);
    setQuantity(Math.max(1, Math.floor(request.initialQuantity ?? 1)));
    setSubmission(undefined);
    setValidationAttempted(false);
    setReplaceOrderId(request.replaceOrderId);
    const frame = window.requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }));
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A versioned request initializes the draft. Live quotes must preserve user input.
  }, [open, request?.requestKey]);

  if (!present || !suppliedContract || !request) return null;

  const strikeMarket = marketConfigs[suppliedContract.pairId];
  const displayedStrikeInput = strikeInput ?? String(suppliedContract.strike);
  const strikeValidation = isCreateMode
    ? validateStrikeInput(displayedStrikeInput, strikeMarket)
    : { strike: suppliedContract.strike, message: "" };
  const activeStrike = isCreateMode ? editableStrike ?? suppliedContract.strike : suppliedContract.strike;
  const activeContract = activeStrike === suppliedContract.strike
    ? suppliedContract
    : { ...suppliedContract, strike: activeStrike };
  const contract = activeContract;

  const orderId = isMarketDetail ? request.targetOrderId : selectedOrderId;
  const selectedOrder = orderId ? orders.find((order) => order.id === orderId) : undefined;
  const ownOrder = isMarketDetail && selectedOrder?.owner === CURRENT_USER;
  const theoreticalQuote = buildTheoreticalQuote(
    marketConfigs[contract.pairId],
    contract.strike,
    contract.side,
    contract.expirationId,
  );
  const calculatedPremium = mode === "buy" ? theoreticalQuote.ask : theoreticalQuote.bid;
  const recommendation = formatOptionsEstimate(calculatedPremium, strikeMarket.premiumPrecision);
  const basePremium = isMarketDetail ? request.initialPremium ?? 0 : selectedOrder?.limitPremium ?? request.initialPremium ?? 0;
  const price = isCreateMode
    ? createPremiumInput === undefined ? calculatedPremium : parsePremium(createPremiumInput)
    : isAdjustmentMode ? basePremium * (1 + premiumAdjustment)
      : isMarketDetail || isPositionClose ? basePremium : parsePremium(premiumInput);
  const enteredQuantity = Number(createAmount) / contract.contractSize;
  const createQuantity = Number.isSafeInteger(enteredQuantity) && enteredQuantity > 0 ? enteredQuantity : 0;
  const amount = isCreateMode ? createQuantity : isMarketDetail ? request.initialQuantity ?? quantity : quantity;
  const underlyingQuantity = amount * contract.contractSize;
  const totalPremium = price * amount;
  const protocolFee = totalPremium * protocolFeeRate;
  const totalCost = totalPremium + protocolFee;
  const premiumReceived = Math.max(0, totalPremium - protocolFee);
  const effectivePremium = mode === "buy" ? totalCost : premiumReceived;
  const requiredCollateral = mode === "sell"
    ? contract.side === "call"
      ? underlyingQuantity
      : contract.strike * underlyingQuantity
    : 0;
  const affordableQuantity = affordableContractQuantity(contract, mode, price);
  const matchingOrders = price > 0
    ? matchingOrdersAtPremium(orders, {
      pairId: contract.pairId,
      optionSide: contract.side,
      strike: contract.strike,
      expirationId: contract.expirationId,
      orderSide: mode,
    }, price)
    : [];
  const executableQuantity = matchingOrders.reduce((total, order) => total + order.remainingQuantity, 0);
  const marketAvailabilityLabel = mode === "buy"
    ? `${formatInteger(executableQuantity)} available`
    : `${formatInteger(matchingOrders.length)} ${matchingOrders.length === 1 ? "buy order" : "buy orders"}`;
  const requestedMaximum = request.maximumQuantity ?? Number.POSITIVE_INFINITY;
  const fundedMaximum = isPositionClose && mode === "sell" ? requestedMaximum : affordableQuantity;
  const maximumQuantity = Math.max(1, Math.min(fundedMaximum, requestedMaximum));
  const breakEven = contract.side === "call"
    ? contract.strike + (underlyingQuantity > 0 ? effectivePremium / underlyingQuantity : 0)
    : contract.strike - (underlyingQuantity > 0 ? effectivePremium / underlyingQuantity : 0);
  const maximumRisk = mode === "buy"
    ? totalCost
    : contract.side === "call"
      ? Infinity
      : Math.max(0, requiredCollateral - premiumReceived);
  const maximumProfit = mode === "buy" && contract.side === "call"
    ? Infinity
    : mode === "buy"
      ? Math.max(0, contract.strike * underlyingQuantity - totalCost)
      : premiumReceived;
  const collateralAsset = contract.side === "call" ? contract.base : contract.quote;
  const collateralValue = formatOptionsTokenAmount(requiredCollateral, collateralAsset);
  const collateralLabel = `${collateralValue} ${collateralAsset}`;

  let validationFeedback: OptionsFeedback | undefined;
  if (strikeValidation.message) {
    validationFeedback = { tone: "error", title: "Invalid strike price", text: strikeValidation.message };
  } else if (isCreateMode && createQuantity === 0) {
    validationFeedback = { tone: "error", title: "Invalid amount", text: `Enter a whole number of options. Each option represents ${contract.contractSize} ${contract.base}.` };
  } else if (isCreateMode && timeInForce !== DEFAULT_OPTION_TIME_IN_FORCE) {
    validationFeedback = { tone: "error", title: "Time in Force unavailable", text: "Choose Good Till Cancelled to place this order." };
  } else if (price <= 0) {
    validationFeedback = { tone: "error", title: "Invalid premium",
      text: isMarketDetail ? "Choose another quoted price from the options chain." : "Your order premium must be greater than zero." };
  } else if (connected && !balanceReady) {
    validationFeedback = { tone: "warning", title: "Wallet balances unavailable", text: "Wait for wallet balances to load and try again." };
  } else if (mode === "buy" && exceedsAvailable(totalCost, contract.availableQuoteBalance)) {
    validationFeedback = { tone: "error", title: "Insufficient balance",
      text: "Open orders already reserve part of your balance. Reduce the option size." };
  } else if (!isPositionClose && mode === "sell" && contract.side === "call" && exceedsAvailable(requiredCollateral, contract.availableBaseBalance)) {
    validationFeedback = { tone: "error", title: "Insufficient collateral",
      text: `Covered Calls require the full ${contract.base} quantity, net of existing order reservations.` };
  } else if (!isPositionClose && mode === "sell" && contract.side === "put" && exceedsAvailable(requiredCollateral, contract.availableQuoteBalance)) {
    validationFeedback = { tone: "error", title: "Insufficient collateral",
      text: `Cash-secured Puts require strike × underlying quantity in ${contract.quote}, net of existing reservations.` };
  }
  const submissionTitle = submission?.ok
    ? isPositionClose ? "Position closed" : submission.remainingQuantity === 0 ? "Order filled" : "Order open"
    : submission?.suggestion ? "Matching price available" : isPositionClose ? "Position could not be closed" : "Order could not be placed";

  function changeQuantity(delta: -1 | 1) {
    setQuantity((current) => delta === 1
      ? Math.min(maximumQuantity, current + 1)
      : Math.max(1, current - 1));
    setSubmission(undefined);
  }

  function submitOrder() {
    if (ownOrder) return;
    if (!connected) {
      onConnect();
      return;
    }
    setValidationAttempted(true);
    if (validationFeedback) {
      return;
    }
    const result = onSubmit({
      pairId: activeContract.pairId,
      optionSide: activeContract.side,
      orderSide: mode,
      strike: activeContract.strike,
      expirationId: activeContract.expirationId,
      limitPremium: price,
      quantity: amount,
      orderExpiryId: isCreateMode && timeInForce === "gtc" ? timeInForce : "1h",
      intent,
      targetOrderId: isMarketDetail ? request?.targetOrderId : undefined,
      linkedOrderId: intent === "counter" ? selectedOrder?.id : undefined,
      closePositionId: request?.positionId,
    }, replaceOrderId);
    setSubmission(result);
    if (result.ok && result.remainingQuantity > 0) setReplaceOrderId(result.orderId);
  }

  function applySuggestion() {
    if (!submission?.suggestion) return;
    setIntent("limit");
    setSelectedOrderId(undefined);
    setPremiumInput(String(submission.suggestion.premium));
    setSubmission(undefined);
  }

  function updateStrikeInput(next: string) {
    setStrikeInput(next);
    const nextValidation = validateStrikeInput(next, strikeMarket);
    if (nextValidation.strike !== undefined) setEditableStrike(nextValidation.strike);
    setSubmission(undefined);
  }

  function commitStrikeInput() {
    if (strikeValidation.strike === undefined) return;
    setStrikeInput(String(strikeValidation.strike));
    if (strikeValidation.strike !== suppliedContract?.strike) onConfigurationChange({ strike: strikeValidation.strike });
  }

  const sideLabel = contract.side === "call" ? "Call" : "Put";
  const actionLabel = mode === "buy" ? "Buy" : "Sell";
  const counterOriginal = intent === "counter" ? selectedOrder : undefined;
  const primaryLabel = isPositionClose
    ? mode === "sell"
      ? `Sell ${formatInteger(quantity)} ${quantity === 1 ? "option" : "options"}`
      : `Buy ${formatInteger(quantity)} to close`
    : isAdjustmentMode
      ? "Save changes"
      : intent === "counter"
    ? "Submit counteroffer"
    : isMarketDetail || intent === "take"
      ? `${actionLabel} ${formatInteger(amount)} ${amount === 1 ? "option" : "options"}`
      : `Place ${mode} order`;
  const settlementLabel = mode === "buy" ? "You Pay" : "Required Collateral";
  const settlementValue = mode === "buy"
    ? formatAssetAmount(totalCost, contract.quote).slice(0, -(contract.quote.length + 1))
    : collateralValue;
  const settlementAsset = mode === "buy" ? contract.quote : collateralAsset;
  const summarySize = isCreateMode && amount === 0 ? `— ${contract.base}` : formatAssetAmount(underlyingQuantity, contract.base);
  const quoteTotal = (value: number) => isCreateMode && (!amount || !price) ? `— ${contract.quote}` : formatAssetAmount(value, contract.quote);
  const cannotSwitchSide = isMarketDetail && availableOrdersForAction(orders, {
    pairId: contract.pairId, optionSide: contract.side, strike: contract.strike, expirationId: contract.expirationId,
    orderSide: mode === "buy" ? "sell" : "buy",
  }, { includeOwn: true }).length === 0;

  return (
    <OptionOrderDrawer
      open={open}
      closing={closing}
      onClose={onClose}
      onExitComplete={onExitComplete}
      title={`${contract.base} / ${contract.quote} · ${formatOptionsStrike(contract.strike, contract.base)}`}
      subtitle={`${contract.expirationLabel} · ${contract.timeRemaining} remaining`}
      side={contract.side}
      scrollRef={scrollRef}
      activeTab={activeTab}
      setActiveTab={setActiveTab}
      greeks={<OptionGreeksPanel contract={contract} mode={mode} amount={amount} />}
      selectedQuote={(isMarketDetail || isPositionClose) && <OptionSelectedQuote mode={mode}>{formatUnitPremium(price)} {contract.quote}</OptionSelectedQuote>}
      footer={<OptionOrderSubmit type="button" disabled={ownOrder || !connected && !walletReady || Boolean(submission?.ok)} onClick={submitOrder}>
        {ownOrder ? "Your order" : !connected ? "Connect wallet"
          : submission?.ok ? (submission.remainingQuantity === 0 ? "Order filled" : "Order open") : primaryLabel}
      </OptionOrderSubmit>}
    >
      <OptionOrderSideToggle mode={mode} disabled={isPositionClose || isAdjustmentMode}
        unavailableSide={cannotSwitchSide ? mode === "buy" ? "sell" : "buy" : undefined}
        onChange={action => onActionChange(action, contract.strike)} />
      {orderChoices}

      {isCreateMode && (
        <OptionContractBuilder
          pair={<AssetPairSelector label="Order asset pair" value={contract.pairId} variant="segmented" network="mainnet" onChange={(pairId) => onConfigurationChange({ pairId })} />}
          side={contract.side}
          onSideChange={side => onConfigurationChange({ side, strike: contract.strike })}
          expiryControl={<OptionsExpiryCalendar
            expiries={optionExpirations.filter(expiry => expiry.timestamp > now).map(expiry => expiry.timestamp / 1000)}
            value={(optionExpirations.find(expiry => expiry.id === contract.expirationId)?.timestamp ?? 0) / 1000}
            onChange={value => {
              const expiry = optionExpirations.find(expiry => expiry.timestamp === value * 1000);
              if (expiry) onConfigurationChange({ expirationId: expiry.id, strike: contract.strike });
            }} />}
          strikeField={<OptionStrikeField quote={contract.quote}
            help={`${formatOptionsStrike(Math.min(...strikeMarket.strikes), contract.base)}–${formatOptionsStrike(Math.max(...strikeMarket.strikes), contract.base)} ${contract.quote}`}>
            <OptionDecimalInput aria-describedby="option-strike-help"
              minimumDigits={optionsStrikeDigits(contract.base)} value={displayedStrikeInput}
              onBlur={commitStrikeInput}
              onKeyDown={event => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              }}
              onValueChange={updateStrikeInput} />
          </OptionStrikeField>}
        />
      )}

      {isCreateMode && (
        <OptionSettlementField label="Premium" asset={contract.quote}>
          <OptionDecimalInput className="trade-number" minimumDigits={2} aria-label={`Premium (${contract.quote})`}
            value={createPremiumInput ?? recommendation.replaceAll(",", "")} disabled={Boolean(submission?.ok)}
            title={createPremiumInput === undefined ? String(calculatedPremium) : undefined}
            onValueChange={value => { setCreatePremiumInput(value); setSubmission(undefined); }} />
        </OptionSettlementField>
      )}

      {isMarketDetail && <FixedOptionPremium mode={mode} asset={contract.quote} value={formatUnitPremium(price)} />}

      {isAdjustmentMode && (
        <PremiumSelector
          mode={mode}
          quote={contract.quote}
          price={price}
          adjustment={premiumAdjustment}
          baseLabel="Current limit"
          marketLabel={marketAvailabilityLabel}
          disabled={Boolean(submission?.ok)}
          onAdjustmentChange={(next) => { setPremiumAdjustment(next); setSubmission(undefined); }}
        />
      )}

      {!isMarketDetail && !isCreateMode && !isAdjustmentMode && !isPositionClose && (
        <section className="option-order-section option-limit-editor" aria-labelledby="option-limit-title">
          <div className="option-section-heading">
            <h3 id="option-limit-title">{intent === "counter" ? "Counteroffer premium" : "Order premium"}</h3>
            <span>{contract.quote} per option</span>
          </div>
          {counterOriginal && (
            <div className="option-counter-terms">
              <div><span>Original</span><strong>{formatAssetAmount(counterOriginal.limitPremium, contract.quote)} · {formatInteger(counterOriginal.remainingQuantity)} options</strong></div>
              <div><span>Proposed</span><strong>{price > 0 ? formatAssetAmount(price, contract.quote) : `— ${contract.quote}`} · {formatInteger(quantity)} options</strong></div>
            </div>
          )}
          <label className="option-premium-field">
            <span>Premium</span>
            <span className="option-premium-input">
              <OptionDecimalInput aria-describedby="option-limit-help" minimumDigits={2} value={premiumInput}
                onValueChange={value => { setPremiumInput(value); setSubmission(undefined); }} />
              <b>{contract.quote}</b>
            </span>
          </label>
          <p id="option-limit-help" className="option-field-help">Set the premium for this new order.</p>
        </section>
      )}

      {isCreateMode ? <>
        <OptionSettlementField label="Amount" asset={contract.base}>
          <OptionDecimalInput className="trade-number" minimumDigits={0} aria-label={`Amount (${contract.base})`}
            placeholder="0.00" value={createAmount} disabled={Boolean(submission?.ok)}
            onValueChange={value => { setCreateAmount(value); setSubmission(undefined); }} />
        </OptionSettlementField>
        <OptionTimeInForceField value={timeInForce} onChange={setTimeInForce} disabled={Boolean(submission?.ok)} />
      </> : <OptionSizeSection
        size={<output aria-live="polite" aria-label={`${amount} ${amount === 1 ? "option" : "options"} selected`}>{formatInteger(amount)}</output>}
        onDecrease={!isMarketDetail && quantity !== 1 && !submission?.ok ? () => changeQuantity(-1) : undefined}
        onIncrease={!isMarketDetail && quantity < maximumQuantity && !submission?.ok ? () => changeQuantity(1) : undefined}
      >
        <OptionSettlementField label={settlementLabel} asset={settlementAsset}>
          <input className="trade-number" value={settlementValue} readOnly />
        </OptionSettlementField>
      </OptionSizeSection>}

      <OptionTradeInformationTabs tradeView={tradeView} setTradeView={setTradeView} />

      {tradeView === "summary" ? (
        <OptionOrderSummary title={<>{actionLabel} {summarySize} {formatOptionsStrike(contract.strike, contract.base)} {sideLabel}</>}>
            <div><dt>Size</dt><dd>{summarySize}</dd></div>
            {isCreateMode && <OptionTimeInForceSummary value={timeInForce} />}
            <div><dt>Premium per {contract.base}</dt><dd>
              {isCreateMode && createPremiumInput === undefined
                ? formatOptionsEstimate(price / contract.contractSize, strikeMarket.premiumPrecision)
                : formatUnitPremium(price / contract.contractSize)} {contract.quote}
            </dd></div>
            <div><dt>Total premium</dt><dd>{quoteTotal(totalPremium)}</dd></div>
            <div><dt>Trade fee</dt><dd>{quoteTotal(protocolFee)}</dd></div>
            {isCreateMode && mode === "sell" && <div><dt>Required collateral</dt><dd>{amount ? collateralLabel : `— ${collateralAsset}`}</dd></div>}
            <div className={`option-summary-total${mode === "sell" ? " option-summary-profit" : ""}`}>
              <dt>
                {mode === "buy" ? "Total cost" : "Profit"}
                {mode === "sell" && <small>Premium after trade fee</small>}
              </dt>
              <dd>{quoteTotal(mode === "buy" ? totalCost : premiumReceived)}</dd>
            </div>
        </OptionOrderSummary>
      ) : (
        <OptionProfitSimulation base={contract.base} quote={contract.quote} side={contract.side} mode={mode}
          currentPrice={contract.currentPrice} collateral={collateralLabel}
          payoff={amount > 0 && price > 0 && !strikeValidation.message ? {
            strike: contract.strike,
            breakEven: breakEven >= 0 ? breakEven : undefined,
            maxProfit: maximumProfit,
            maxLoss: maximumRisk,
            pnlAtPrice: (spot) => payoffAtPrice(spot, contract.strike, contract.side, mode, underlyingQuantity, totalPremium, protocolFee),
          } : undefined} />
      )}

      {ownOrder ? <OptionsInlineFeedback feedback={{ tone: "warning", title: "Your order", text: "You can inspect this order here. Manage it in Positions & Orders." }} />
        : submission ? <OptionsInlineFeedback feedback={{ tone: submission.ok ? "success" : submission.suggestion ? "warning" : "error",
        title: submissionTitle, text: submission.message }}>
        {submission.suggestion && <div className="option-premium-suggestion">
          <span>{submission.suggestion.message}</span>
          <button type="button" onClick={applySuggestion}>Review and apply</button>
        </div>}
      </OptionsInlineFeedback> : validationAttempted && validationFeedback && <OptionsInlineFeedback feedback={validationFeedback} />}
    </OptionOrderDrawer>
  );
}
