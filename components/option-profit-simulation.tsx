"use client";

import { useEffect, useId, useRef, useState, type PointerEvent } from "react";
import { formatOptionsPrice, formatOptionsStrike, formatOptionsTokenAmount, optionsPriceDigits } from "./financial-format";
import type { OptionSide, OrderSide } from "./options-market";

type Payoff = {
  strike: number;
  breakEven?: number;
  maxProfit: number;
  maxLoss: number;
  pnlAtPrice: (price: number) => number;
};

type ProfitSimulationProps = {
  base: string;
  quote: string;
  side: OptionSide;
  mode: OrderSide;
  currentPrice?: number;
  payoff?: Payoff;
  collateral?: string;
  settlesInBase?: boolean;
};

const viewHeight = 228;
const compactAmount = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 4 });

function ticks(low: number, high: number, count: number) {
  const step = (high - low) / count;
  const unit = 10 ** Math.floor(Math.log10(step));
  const increment = ([1, 2, 2.5, 5, 10].find(value => value * unit >= step) ?? 10) * unit;
  const first = Math.ceil(low / increment);
  const last = Math.floor(high / increment);
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => (first + index) * increment);
}

function axisAmount(value: number) {
  const amount = Math.abs(value);
  if (!amount) return "0";
  const label = amount >= 10000 ? compactAmount.format(amount)
    : amount < 0.0001 ? amount.toExponential(1) : Number(amount.toPrecision(4)).toString();
  return (value > 0 ? "+" : "−") + label;
}

// Interpolate prices, then evaluate the payoff. The cursor never cuts across the strike.
function useAnimatedPrice(target: number | undefined, duration: number) {
  const [value, setValue] = useState(target);
  const last = useRef(target);
  useEffect(() => {
    const start = last.current;
    if (start === target) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const begin = performance.now();
    let frame: number;
    function animate(now: number) {
      const t = reduce || !duration ? 1 : Math.min(1, Math.max(0, now - begin) / duration);
      last.current = start === undefined || target === undefined || t === 1
        ? target : target + (start - target) * (1 - t) ** 3;
      setValue(last.current);
      if (last.current !== target) frame = requestAnimationFrame(animate);
    }
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [target, duration]);
  return target === undefined ? undefined : value ?? target;
}

export function OptionPayoffChart({
  base, quote, side, mode, currentPrice, payoff, priceTitle,
}: Omit<ProfitSimulationProps, "payoff"> & { priceTitle?: string; payoff: Pick<Payoff, "strike" | "breakEven" | "pnlAtPrice"> }) {
  const chartId = useId();
  const container = useRef<HTMLDivElement>(null);
  const [viewWidth, setWidth] = useState(400);
  const [pointer, setPointer] = useState<number>();
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(260, Math.round(entry.contentRect.width))));
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);

  const { strike, breakEven, pnlAtPrice } = payoff;
  const spot = useAnimatedPrice(currentPrice, 240);
  const anchors = [strike, breakEven ?? strike, spot ?? strike];
  const low = Math.min(...anchors);
  const high = Math.max(...anchors);
  const padding = Math.max(strike * 0.065, (high - low) * 0.55);
  const minimum = Math.max(low * 0.001, low - padding);
  const maximum = high + padding;
  const span = maximum - minimum;
  const ends = [0, pnlAtPrice(minimum), pnlAtPrice(maximum), pnlAtPrice(strike)];
  const bottom = Math.min(...ends);
  const top = Math.max(...ends);
  const margin = (top - bottom) * 0.12 || Number.EPSILON;
  const yMin = bottom - margin;
  const yMax = top + margin;
  const yTicks = ticks(yMin, yMax, 5);
  const plot = {
    left: Math.max(36, ...yTicks.map(tick => axisAmount(tick).length * 7 + 16)),
    right: viewWidth - 14, top: 14, bottom: viewHeight - 33,
  };
  const width = plot.right - plot.left;
  const height = plot.bottom - plot.top;
  const x = (price: number) => plot.left + (price - minimum) / span * width;
  const y = (pnl: number) => plot.top + (yMax - pnl) / (yMax - yMin) * height;
  const zero = y(0);
  const places = Math.min(14, Math.max(optionsPriceDigits(strike, base), Math.ceil(-Math.log10(span / 10))));
  const formatAxisPrice = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
  const digits = Math.max(formatAxisPrice(high).length, formatAxisPrice(low).length);
  const xTicks = ticks(minimum, maximum, Math.max(2, width / (digits * 7 + 14)))
    .filter(price => x(price) < viewWidth - digits * 3.5 - 4);
  const prices = [...new Set([minimum, ...anchors, maximum, ...Array.from({ length: 47 }, (_, i) => minimum + (i + 1) / 48 * span)])]
    .sort((a, b) => a - b);
  const line = prices.map((price, i) => `${i ? "L" : "M"}${x(price)} ${y(pnlAtPrice(price))}`).join(" ");
  const area = `${line} L${plot.right} ${zero} L${plot.left} ${zero} Z`;
  const markers = [
    { key: "current", label: "Price", price: spot },
    { key: "strike", label: "Strike", price: strike },
    { key: "break-even", label: "Break-even", price: breakEven },
  ].filter((marker): marker is { key: string; label: string; price: number } => marker.price !== undefined);

  const hovering = pointer !== undefined;
  const cursor = hovering ? minimum + span * pointer : undefined;
  const snapped = cursor !== undefined && markers.find(marker => Math.abs(x(marker.price) - x(cursor)) < 3);
  // Sample the price shown in the tooltip. Preserve exact ledger values at the markers.
  const rounded = cursor === undefined ? undefined : Math.round(cursor * 10 ** places) / 10 ** places;
  const target = snapped ? snapped.price : rounded ?? currentPrice;
  const animated = useAnimatedPrice(target, hovering ? 55 : 240);
  const price = animated === undefined ? undefined : Math.max(minimum, Math.min(maximum, animated));
  const pnl = price === undefined ? undefined : pnlAtPrice(price);
  const px = price === undefined ? plot.left : x(price);
  const py = pnl === undefined ? zero : y(pnl);
  function movePointer(event: PointerEvent<SVGSVGElement>) {
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    setPointer(Math.max(0, Math.min(1, (point.x - plot.left) / width)));
  }

  return <div className="option-payoff-content">
    <div className="option-payoff-chart" ref={container}>
      <svg viewBox={`0 0 ${viewWidth} ${viewHeight}`} role="img"
        aria-labelledby={`${chartId}-title ${chartId}-desc`} onPointerDown={movePointer}
        onPointerMove={movePointer} onPointerLeave={() => setPointer(undefined)} onPointerCancel={() => setPointer(undefined)}
        tabIndex={0} onBlur={() => setPointer(undefined)} onKeyDown={event => {
          if (event.key === "Escape") setPointer(undefined);
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const step = event.key === "ArrowRight" ? 0.01 : -0.01;
          setPointer(previous => Math.min(1, Math.max(0, (previous ?? ((spot ?? strike) - minimum) / span) + step)));
        }}>
        <title id={chartId + "-title"}>{mode === "buy" ? "Bought" : "Sold"} {side} payoff at expiration</title>
        <desc id={chartId + "-desc"}>P&amp;L in {quote} by {base} expiration price. Use the left and right arrows to explore outcomes.</desc>
        <defs>
          {["profit", "loss"].map(region => <linearGradient key={region} id={chartId + "-" + region}
            gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={zero} y2={region === "profit" ? plot.top : plot.bottom}>
            <stop offset="0%" stopColor={region === "profit" ? "var(--trade-positive)" : "var(--trade-negative)"} stopOpacity=".025" />
            <stop offset="100%" stopColor={region === "profit" ? "var(--trade-positive)" : "var(--trade-negative)"} stopOpacity=".24" />
          </linearGradient>)}
          <clipPath id={chartId + "-positive"}><rect width={viewWidth} height={zero} /></clipPath>
          <clipPath id={chartId + "-negative"}><rect y={zero} width={viewWidth} height={viewHeight - zero} /></clipPath>
        </defs>
        {yTicks.map((tick, i) => <g key={i}>
          <line className={tick === 0 ? "option-chart-zero" : "option-chart-grid"} x1={plot.left} x2={plot.right} y1={y(tick)} y2={y(tick)} />
          <text className="option-chart-axis-label" textAnchor="end" x={plot.left - 9} y={y(tick) + 4}>{axisAmount(tick)}</text>
        </g>)}
        {xTicks.map((tick, i) => <g key={i}>
          <line className="option-chart-grid" x1={x(tick)} x2={x(tick)} y1={plot.top} y2={plot.bottom} />
          <text className="option-chart-axis-label" textAnchor="middle" x={x(tick)} y={viewHeight - 11}>{formatAxisPrice(tick)}</text>
        </g>)}
        {markers.map(marker => {
          // Share the vertical track when indicators are closer than a stroke width.
          const neighbors = markers.filter(other => Math.abs(x(other.price) - x(marker.price)) < 3);
          const slot = neighbors.indexOf(marker);
          const segment = height / neighbors.length;
          return <line key={marker.key} className={`option-chart-marker option-chart-marker--${marker.key}`}
            x1={x(marker.price)} x2={x(marker.price)} y1={plot.top + slot * segment} y2={plot.top + (slot + 1) * segment} />;
        })}
        {["profit", "loss"].map(region => <g key={region} clipPath={`url(#${chartId}-${region === "profit" ? "positive" : "negative"})`}>
          <path className="option-chart-area" d={area} fill={`url(#${chartId}-${region})`} />
          <path className={`option-chart-line option-chart-line--${region}`} pathLength="1" d={line} />
        </g>)}
        {spot !== undefined && <circle className="option-chart-current" cx={x(spot)} cy={y(pnlAtPrice(spot))} r="4.5" />}
        <g className="option-chart-probe" data-visible={hovering}>
          <path className="option-chart-hover-line" d={`M${px} ${plot.top}V${plot.bottom} M${plot.left} ${py}H${plot.right}`} />
        </g>
        {price !== undefined && <circle className="option-chart-point" data-active={hovering} cx={px} cy={py} r="4.5" />}
      </svg>
      <div className="option-chart-tooltip" data-visible={hovering} role="status" aria-hidden={!hovering}
        style={{ left: `clamp(0.375rem, ${px + (px > viewWidth / 2 ? -178 : 14)}px, 100% - 10.625rem)`,
          top: py < viewHeight / 2 ? "56%" : "10%" }}>
        {price !== undefined && pnl !== undefined && <>
          <span>{base} price <b>{snapped ? formatOptionsPrice(price, base) : formatAxisPrice(price)}</b></span>
          <span>P&amp;L <strong className={pnl === 0 ? "" : pnl > 0 ? "trade-positive" : "trade-negative"}>
            {pnl > 0 ? "+" : ""}{formatOptionsTokenAmount(pnl, quote)} {quote}
          </strong></span>
        </>}
      </div>
    </div>
    <div className="option-chart-legend">
      {markers.map(({ key, label, price }) => (
        <span key={key} title={key === "current" ? priceTitle : undefined}>
          <svg width="18" height="6" aria-hidden="true">
            <line className={`option-chart-marker option-chart-marker--${key}`} x1="1" x2="17" y1="3" y2="3" />
          </svg>
          {label}
          <b className="trade-number">{key === "strike" ? formatOptionsStrike(price, base) : formatOptionsPrice(key === "current" ? currentPrice ?? price : price, base)}</b>
        </span>
      ))}
    </div>
  </div>;
}

export function OptionProfitSimulation({ base, quote, side, mode, currentPrice, payoff, collateral, settlesInBase }: ProfitSimulationProps) {
  const formatMetric = (value?: number) => value === undefined ? "—"
    : value === Infinity ? "Uncapped" : `${formatOptionsTokenAmount(value, quote)} ${quote}`;
  return (
    <section id="option-profit-simulation-panel" className="option-trade-view-panel option-profit-simulation"
      role="tabpanel" aria-labelledby="option-profit-title">
      <div className="option-section-heading">
        <h3 id="option-profit-title">Profit Simulation</h3>
        <span>At expiration</span>
      </div>
      <dl className="option-profit-metrics">
        <div><dt>Break-even price</dt><dd>{payoff?.breakEven === undefined ? "—" : `${formatOptionsPrice(payoff.breakEven, base)} ${quote}`}</dd></div>
        <div className="is-profit"><dt>Maximum profit</dt><dd>{formatMetric(payoff?.maxProfit)}</dd></div>
        <div className="is-loss"><dt>Maximum loss or obligation</dt><dd>{formatMetric(payoff?.maxLoss)}</dd></div>
        {mode === "sell" && <div><dt>Required collateral</dt><dd>{collateral ?? "—"}</dd></div>}
      </dl>
      <div className="option-payoff-section" aria-labelledby="option-payoff-title">
        <div className="option-section-heading option-payoff-heading">
          <h3 id="option-payoff-title">Payoff at expiration</h3>
          <span>Estimated P&amp;L in {quote}</span>
        </div>
        {payoff
          ? <OptionPayoffChart base={base} quote={quote} side={side} mode={mode} currentPrice={currentPrice} payoff={payoff} />
          : <div className="option-payoff-chart option-payoff-empty">—</div>}
        {payoff && settlesInBase && <p className="option-payoff-note">Call payouts in {base} are valued in {quote} at expiration.</p>}
      </div>
    </section>
  );
}
