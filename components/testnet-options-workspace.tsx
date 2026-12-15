"use client";

import { useCallback, useState, type FormEvent } from "react";
import { OptionsAssetPairSelector } from "./asset-pair-selector";
import type { NewOrderTerms, OrderForm, TestnetFillReceipt } from "./live-options-workspace";
import {
  FixedOptionPremium, OptionContractBuilder, OptionDecimalInput, OptionOrderDrawer, OptionOrderSideToggle, OptionOrderSubmit, OptionOrderSummary,
  OptionSelectedQuote, OptionSettlementField, OptionSizeSection, OptionStrikeField, OptionTradeInformationTabs,
  OptionTimeInForceField, OptionTimeInForceSummary,
  OptionWholeOrderField,
} from "./option-detail-drawer";
import { OptionProfitSimulation } from "./option-profit-simulation";
import {
  formatOptionsDecimal, formatOptionsPrice, formatOptionsQuantity, formatOptionsStrike, formatOptionsTokenAmount,
  formatUnitPremium, optionsStrikeDigits,
} from "./financial-format";
import { ledgerBook, unitPremium as ledgerUnitPremium } from "./options-book";
import { OptionsInlineFeedback, type OptionsFeedback } from "./options-feedback";
import { OptionsLoadingContent } from "./options-loading-content";
import { DEFAULT_OPTION_TIME_IN_FORCE, type OptionTimeInForce } from "./options-market";
import {
  compatibleOrders, optionsDisplayPrice, formatOptionsAmount, formatOptionsExpiry, optionsPairId,
  optionEscrow, PRICE_SCALE, testnetOptionPayoff, type LedgerOrder, type LedgerPosition, type OptionsDeployment, type OptionsIndex, type OptionsMarket, type OptionTerms, type TestnetOptionsPair,
} from "./options-model";
import {
  MyOrders, OptionsChain, OptionsExpirySelector, OptionsMarketHeader, OptionsOrderBookToolbar, WalletOrdersGate,
  useExpirationCountdown, type OptionsChainRow,
} from "./options-workspace";
import { spotAssetDecimals } from "./spot-utils";
import { TestnetOrders, TestnetPositions } from "./options-positions";
import { OptionsExpiryCalendar } from "./options-expiry-calendar";
import type { WalletContextValue } from "./wallet-provider";

type TestnetOptionsProps = {
  wallet: WalletContextValue;
  deployment: OptionsDeployment;
  index?: OptionsIndex;
  market?: OptionsMarket;
  pairs: TestnetOptionsPair[];
  pair?: TestnetOptionsPair;
  catalogReady: boolean;
  expiryLoading: boolean;
  priceLoading: boolean;
  chainLoading: boolean;
  loadError: string;
  book: LedgerOrder[];
  ownOrders: LedgerOrder[];
  ownPositions: LedgerPosition[];
  trading: boolean;
  canMatch: boolean;
  pending: boolean;
  pageFeedback?: OptionsFeedback;
  drawerFeedback?: OptionsFeedback;
  fillReceipt?: TestnetFillReceipt;
  draft: { amount?: bigint; totalPremium?: bigint; terms?: OptionTerms; escrow?: ReturnType<typeof optionEscrow> };
  form: OrderForm;
  unitPremium: string;
  onPremiumChange: (value: string) => void;
  timeInForce: OptionTimeInForce;
  onTimeInForceChange: (value: OptionTimeInForce) => void;
  expiryChoice: string;
  expiryPresets: number[];
  onChange: <K extends keyof OrderForm>(field: K, value: OrderForm[K]) => void;
  onClearDrawerFeedback: () => void;
  onStartOrder: (terms?: NewOrderTerms) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onFill: (order: LedgerOrder) => void;
  onPairChange: (id: string) => void;
  onLoadMore: () => void;
  onCancel: (id: number) => void;
  onMatch: (maker: LedgerOrder, counter: LedgerOrder) => void;
  onSettle: (position: LedgerPosition) => void;
};

const expiryDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const fullExpiryDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function assetLabel(address?: string, code?: string) {
  return code ?? (address ? `${address.slice(0, 5)}…${address.slice(-4)}` : "—");
}

function compareAmount(left: bigint, right: bigint) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function TestnetExpirySubtitle({ expiry, showTime, loading }: { expiry: number; showTime: boolean; loading?: boolean }) {
  const countdown = useExpirationCountdown(expiry * 1000);
  const subtitle = expiry ? <time dateTime={new Date(expiry * 1000).toISOString()} title={formatOptionsExpiry(expiry)}>
    {fullExpiryDate.format(expiry * 1000)}{showTime && " " + formatOptionsExpiry(expiry).slice(11)} · {countdown === "Expired" ? countdown : countdown + " remaining"}
  </time> : "Select an expiry";
  return loading === undefined ? subtitle :
    <OptionsLoadingContent className="options-expiry-subtitle-loading" loading={loading}>{subtitle}</OptionsLoadingContent>;
}

function TestnetFillDrawer({
  maker, orderChoices, mode, pairLabel, base, quote, baseScale, quoteScale, currentPrice, hasSettlementPrecision, otherQuote, feedback, waiting, filled,
  pending, canFill, connected, ownOrder, onFill, onMatch, matchId, useMatchAsPrimary, tradeView, setTradeView, ...drawer
}: Pick<Parameters<typeof OptionOrderDrawer>[0], "open" | "closing" | "onClose" | "onExitComplete" | "activeTab" | "setActiveTab"> & {
  maker: LedgerOrder;
  orderChoices?: React.ReactNode;
  mode: "buy" | "sell";
  pairLabel: string;
  base: string;
  quote: string;
  baseScale: number;
  quoteScale: number;
  currentPrice?: number;
  hasSettlementPrecision: boolean;
  otherQuote?: () => void;
  feedback?: OptionsFeedback;
  waiting: boolean;
  filled: boolean;
  pending: boolean;
  canFill: boolean;
  connected: boolean;
  ownOrder: boolean;
  onFill: () => void;
  onMatch?: () => void;
  matchId?: number;
  useMatchAsPrimary: boolean;
  tradeView: "summary" | "profit";
  setTradeView: (view: "summary" | "profit") => void;
}) {
  const buy = mode === "buy";
  const action = buy ? "Buy" : "Sell";
  const side = maker.kind === "Call" ? "call" : "put";
  const strike = formatOptionsStrike(maker.strike, base);
  const premium = formatOptionsTokenAmount(maker.premium, quote, quoteScale);
  const size = formatOptionsQuantity(maker.amount, baseScale);
  const baseCollateral = !buy && side === "call";
  const settlementAsset = baseCollateral ? base : quote;
  const terms: OptionTerms = { ...maker, side: buy ? "Buy" : "Sell" };
  let settlement = "—";
  try {
    const escrow = optionEscrow(terms);
    settlement = formatOptionsTokenAmount(escrow.amount, settlementAsset, baseCollateral ? baseScale : quoteScale);
  } catch { /* The same collateral check runs before submission and explains the issue in the drawer. */ }
  const primaryLabel = filled ? "Order filled" : useMatchAsPrimary ? "Match orders" : waiting ? "Waiting for match"
    : ownOrder ? "Your order" : connected ? `${action} 1 option` : "Connect wallet";

  return <OptionOrderDrawer {...drawer} dismissOnOutside={!pending} title={`${pairLabel} · ${strike}`} side={side}
    subtitle={<TestnetExpirySubtitle expiry={maker.expiry} showTime />}
    selectedQuote={<OptionSelectedQuote mode={mode}>{premium} {quote}</OptionSelectedQuote>}
    greeks={<section className="option-greeks-panel">
      <div className="option-section-heading"><h3>Position Greeks</h3><p>Unavailable on Testnet</p></div>
    </section>}
    footer={<OptionOrderSubmit type="button" aria-busy={pending}
      disabled={pending || filled || !canFill || (waiting && !useMatchAsPrimary) || drawer.activeTab !== "trade"}
      onClick={useMatchAsPrimary ? onMatch : onFill}>
      {pending ? "Submitting…" : primaryLabel}
    </OptionOrderSubmit>}>
    <OptionOrderSideToggle mode={mode} disabled={pending} unavailableSide={otherQuote ? undefined : buy ? "sell" : "buy"}
      onChange={next => { if (next !== mode) otherQuote?.(); }} />
    {orderChoices}
    <FixedOptionPremium mode={mode} asset={quote} value={premium} />
    <OptionSizeSection size={<output className="trade-number" aria-label="Whole order size">{size} {base}</output>}>
      <OptionSettlementField label={buy ? "You Pay" : "Required Collateral"} asset={settlementAsset}>
        <input className="trade-number" value={settlement} readOnly />
      </OptionSettlementField>
    </OptionSizeSection>
    <OptionTradeInformationTabs tradeView={tradeView} setTradeView={setTradeView} />
    {tradeView === "summary" ? <OptionOrderSummary title={`${action} ${size} ${base} ${strike} ${maker.kind}`}>
      <div><dt>Size</dt><dd title={formatOptionsAmount(maker.amount, baseScale) + " " + base}>{size} {base}</dd></div>
      <div><dt>Order Price</dt><dd>{formatUnitPremium(ledgerUnitPremium(maker, baseScale, quoteScale))} {quote} / {base}</dd></div>
      <OptionTimeInForceSummary value={DEFAULT_OPTION_TIME_IN_FORCE} />
      <div><dt>Network fee</dt><dd>— XLM</dd></div>
      <div className={`option-summary-total${buy ? "" : " option-summary-profit"}`}>
        <dt>Total Premium</dt>
        <dd title={formatOptionsAmount(maker.premium, quoteScale) + " " + quote}>{premium} {quote}</dd>
      </div>
    </OptionOrderSummary> : <OptionProfitSimulation base={base} quote={quote} side={side} mode={mode}
      currentPrice={currentPrice} settlesInBase={side === "call"}
      collateral={settlement === "—" ? undefined : `${settlement} ${settlementAsset}`}
      payoff={hasSettlementPrecision ? testnetOptionPayoff(terms, quoteScale) : undefined} />}
    {feedback && <OptionsInlineFeedback feedback={feedback} />}
    {onMatch && !useMatchAsPrimary && <button className="trade-button trade-button--secondary" type="button" disabled={pending} onClick={onMatch}>
      Match with #{matchId}
    </button>}
  </OptionOrderDrawer>;
}

export function TestnetOptionsWorkspace({
  wallet, deployment, index, market, pairs, pair, catalogReady, chainLoading, loadError, book, ownOrders, ownPositions, trading, canMatch, pending, draft,
  pageFeedback, drawerFeedback, fillReceipt, form, unitPremium, onPremiumChange, timeInForce, onTimeInForceChange,
  expiryChoice, expiryPresets, expiryLoading, priceLoading,
  onChange, onClearDrawerFeedback, onStartOrder, onSubmit, onFill,
  onPairChange, onLoadMore, onCancel, onMatch, onSettle,
}: TestnetOptionsProps) {
  const [ticket, setTicket] = useState<{ order?: LedgerOrder }>();
  const [closing, setClosing] = useState(false);
  const [activeTab, setActiveTab] = useState<"trade" | "greeks">("trade");
  const [tradeView, setTradeView] = useState<"summary" | "profit">("summary");
  const close = useCallback(() => { if (!pending) setClosing(true); }, [pending]);
  const finishClose = useCallback(() => {
    setTicket(undefined);
    setClosing(false);
  }, []);
  const connect = () => void wallet.connect();
  const base = assetLabel(pair?.base, pair?.baseAsset?.code);
  const quote = assetLabel(pair?.quote, pair?.quoteAsset?.code);
  const pairLabel = pair ? `${base} / ${quote}` : "Select a market";
  const baseScale = pair?.baseAsset ? spotAssetDecimals(pair.baseAsset) : 7;
  const quoteScale = pair?.quoteAsset ? spotAssetDecimals(pair.quoteAsset) : 7;
  const hasSettlementPrecision = Boolean(pair?.baseAsset && pair.quoteAsset && baseScale === quoteScale);
  const enabled = new Set(expiryPresets);
  const expiry = Number(expiryChoice);
  const selectedExpiry = expiry ? { id: expiryChoice, timestamp: expiry * 1000 } : undefined;
  const expiryLabel = expiry ? formatOptionsExpiry(expiry) : "the selected expiry";
  const calendarDates = expiryPresets.map(value => new Date(value * 1000).toISOString().slice(0, 10));
  const hasMultipleExpiries = (index: number) => calendarDates.indexOf(calendarDates[index]) !== calendarDates.lastIndexOf(calendarDates[index]);
  const choices = expiryPresets.map((value, index) => {
    const exact = formatOptionsExpiry(value);
    const date = expiryDate.format(value * 1000);
    return {
      id: String(value),
      label: hasMultipleExpiries(index) ? date + " " + exact.slice(11) : date,
      title: exact,
    };
  });
  const referencePrice = index?.value;
  const currentPrice = referencePrice ? Number(referencePrice) / Number(PRICE_SCALE) : undefined;
  const price = optionsDisplayPrice(index, market?.now ?? index?.newest ?? 0);
  const priceTitle = price && `${price.indicative ? "Indicative · " : ""}Chainlink · Oldest observation ${formatOptionsExpiry(price.updated)}`;
  const reference = referencePrice === undefined || referencePrice <= 0 ? undefined : formatOptionsPrice(referencePrice, base) + " " + quote;
  const levels = ledgerBook(loadError || !market?.activePair ? [] : book, expiry, market?.now ?? 0);
  const strikes = [...levels.keys()].sort(compareAmount);
  const externalOrder = (order: LedgerOrder) => order.trader !== wallet.address;

  function openTicket(order?: LedgerOrder) {
    if (wallet.isAuthenticated) void wallet.refreshOptionsWalletNetwork();
    onClearDrawerFeedback();
    setClosing(false);
    setActiveTab("trade");
    setTradeView("summary");
    setTicket({ order });
  }

  function openCreateTicket(terms?: NewOrderTerms) {
    onStartOrder(terms);
    openTicket();
  }

  const rows = strikes.map((strike): OptionsChainRow => {
    const quotes = (kind: LedgerOrder["kind"]) => {
      const { bid, ask } = levels.get(strike)![kind];
      function getQuote(orders: LedgerOrder[]) {
        if (!orders.length) return;
        const maker = orders.find(externalOrder) ?? orders[0];
        const size = orders.reduce((sum, order) => sum + order.amount, BigInt(0));
        return {
          price: ledgerUnitPremium(orders[0], baseScale, quoteScale),
          size: formatOptionsQuantity(size, baseScale),
          count: orders.length,
          own: !externalOrder(maker),
          selected: orders.some(order => ticket?.order?.id === order.id),
          disabled: pending,
          onSelect: () => openTicket(maker),
        };
      }
      return { bid: getQuote(bid), ask: getQuote(ask) };
    };
    return {
      key: String(strike), strike: formatOptionsStrike(strike, base),
      call: quotes("Call"), put: quotes("Put"),
      onCreate: trading && !pending && enabled.has(expiry) ? (action, side) => openCreateTicket({
        side: action === "buy" ? "Buy" : "Sell",
        kind: side === "call" ? "Call" : "Put",
        strike: formatOptionsAmount(strike, 14),
      }) : undefined,
    };
  });
  const maker = ticket?.order;
  const fillMode = maker?.side === "Buy" ? "sell" : "buy";
  const makerRow = maker && maker.expiry === expiry ? levels.get(maker.strike)?.[maker.kind] : undefined;
  const oppositeLevel = makerRow?.[fillMode === "sell" ? "ask" : "bid"];
  const otherQuote = oppositeLevel?.find(externalOrder) ?? oppositeLevel?.[0];
  const selectedLevel = makerRow?.[fillMode === "sell" ? "bid" : "ask"];
  const orderChoices = maker && selectedLevel && selectedLevel.length > 1 && selectedLevel.some(order => order.id === maker.id) &&
    <OptionWholeOrderField value={String(maker.id)} disabled={pending} onChange={id => {
      const order = selectedLevel.find(item => item.id === Number(id));
      if (order) openTicket(order);
    }}>
      {selectedLevel.map(order => <option key={order.id} value={order.id}>
        #{order.id} · {formatOptionsQuantity(order.amount, baseScale)} {base} · {formatOptionsTokenAmount(order.premium, quote, quoteScale)} {quote}
        {!externalOrder(order) && " (yours)"}
      </option>)}
    </OptionWholeOrderField>;
  const liveMaker = maker && market?.orders.find(order => order.id === maker.id);
  const makerOpen = maker && book.some(order => order.id === maker.id);
  const makerAvailable = maker && makerOpen && trading && enabled.has(maker.expiry);
  const makerExpired = maker && market && maker.expiry <= market.now;
  const receipt = maker && fillReceipt?.makerId === maker.id ? fillReceipt : undefined;
  const submittedOrder = receipt?.status === "waiting" ? ownOrders.find(order => order.id === receipt.orderId) : undefined;
  const counterCandidates = maker && market && makerAvailable ? book.filter(order => compatibleOrders(maker, order, market.now)) : [];
  const ownCounter = counterCandidates.find(order => order.id === submittedOrder?.id)
    ?? counterCandidates.find(order => order.trader === wallet.address);
  const keeperCounter = canMatch ? ownCounter ?? counterCandidates[0] : undefined;
  const counterPending = !submittedOrder || submittedOrder.status === "Open" && Boolean(market && submittedOrder.expiry > market.now);
  const waiting = Boolean(ownCounter || receipt?.status === "waiting" && counterPending);
  const matchedPosition = liveMaker?.positionId === undefined ? undefined : ownPositions.find(position => position.id === liveMaker.positionId);
  const filled = receipt?.status === "filled" || submittedOrder?.status === "Matched" || Boolean(matchedPosition);
  const positionId = receipt?.status === "filled" ? receipt.positionId : submittedOrder?.positionId ?? matchedPosition?.id;
  const ownMaker = Boolean(maker && !externalOrder(maker));
  const fillFeedback: OptionsFeedback | undefined = filled
    ? { title: "Fill confirmed on Testnet", text: positionId === undefined ? "Your position is now open." : `Position #${positionId} opened.`,
      tone: "success", transactionUrl: receipt?.status === "filled" ? receipt.transactionUrl : undefined }
    : drawerFeedback ?? (waiting ? {
      title: makerOpen ? "Waiting for match" : "Original order closed",
      text: makerOpen ? "Waiting for a keeper to match the orders." : "The selected order is no longer open. Your counterorder can still be matched or cancelled.",
      tone: "warning", transactionUrl: receipt?.transactionUrl,
    } : maker && !makerAvailable && !makerExpired && (loadError || catalogReady) ? {
      title: "Order unavailable",
      text: loadError ? "Could not read the order. " + loadError
        : "This order is unavailable. Choose another price in the options chain.", tone: "warning",
    } : ownMaker ? {
      title: "Your order", text: "You can inspect this order here. Manage it in Positions & Orders.", tone: "warning",
    } : undefined);
  const mode = form.side === "Buy" ? "buy" : "sell";
  const side = form.kind === "Call" ? "call" : "put";
  const { amount, totalPremium, escrow, terms } = draft;
  const premiumDisplay = totalPremium === undefined ? "—" : formatOptionsTokenAmount(totalPremium, quote, quoteScale);
  const amountDisplay = amount === undefined ? "—" : formatOptionsQuantity(amount, baseScale);
  const baseCollateral = mode === "sell" && side === "call";
  const settlementAsset = baseCollateral ? base : quote;
  const settlement = escrow ? formatOptionsTokenAmount(escrow.amount, settlementAsset, baseCollateral ? baseScale : quoteScale) : "—";
  const displayStrike = formatOptionsDecimal(form.strike, optionsStrikeDigits(base)) || "—";
  const walletOrders = {
    open: ownPositions.filter(position => position.status === "Open"),
    unfilled: ownOrders.filter(order => order.status === "Open"),
    history: [...ownOrders.filter(order => order.status !== "Open"), ...ownPositions.filter(position => position.status === "Settled")],
  };
  const pairOptions = pairs.map(({ base, quote, baseAsset, quoteAsset }) => ({
    id: optionsPairId({ base, quote }), base: assetLabel(base, baseAsset?.code), quote: assetLabel(quote, quoteAsset?.code),
    name: baseAsset?.name ?? base, mark: baseAsset?.code.slice(0, 1) ?? "?", asset: baseAsset,
  }));
  const pairValue = pair ? optionsPairId(pair) : "";

  return (
    <div className="testnet-options">
      <OptionsMarketHeader pair={<OptionsAssetPairSelector label="Underlying market" value={pairValue}
        pairs={pairOptions} disabled={!catalogReady || pending} onChange={onPairChange} />}
        priceLabel="Price" price={reference === undefined ? "—" : base + " - " + reference} priceLoading={priceLoading}
        priceTitle={priceTitle} />
      <OptionsExpirySelector expiry={selectedExpiry} choices={choices} onChange={value => onChange("expiry", value)}
        disabled={pending || Boolean(loadError)} loading={expiryLoading} emptyLabel={loadError ? "Contract read failed" : undefined} />
      {market && !market.activePair && <OptionsInlineFeedback feedback={{ tone: "warning", title: "Pair unavailable", text: pairLabel + " is disabled on this Options contract." }} />}
      {market?.paused && <OptionsInlineFeedback feedback={{ tone: "warning", title: "Trading paused", text: "New orders and matching are paused. Open orders can still be cancelled." }} />}
      <OptionsOrderBookToolbar description="Automatic matching of compatible whole orders" createOrder={
          <button className={"trade-button trade-button--primary" + (wallet.isAuthenticated ? "" : " wallet-connect-button")} type="button"
            disabled={wallet.isAuthenticated ? pending : !wallet.isReady || wallet.isConnecting}
            onClick={() => wallet.isAuthenticated ? openCreateTicket() : connect()}>
            {wallet.isAuthenticated ? "Create order" : wallet.isConnecting ? "Connecting…" : "Connect wallet"}
          </button>
      } />
      <OptionsChain base={base} quote={quote} expiryLabel={expiryLabel} rows={rows} loading={chainLoading}
        markerIndex={referencePrice === undefined ? -1 : strikes.findIndex(strike => strike > referencePrice)}
        markerLabel={reference && `Price: ${reference}`}
        emptyLabel={loadError ? "Order book unavailable." : undefined} />
      {pageFeedback && <OptionsInlineFeedback feedback={pageFeedback} />}
      {market?.hasMore && <button className="trade-button trade-button--secondary" type="button" disabled={pending} onClick={onLoadMore}>Load older positions</button>}
      {wallet.isAuthenticated ? <MyOrders loading={chainLoading}
        counts={{ open: walletOrders.open.length, unfilled: walletOrders.unfilled.length, history: walletOrders.history.length }}
      >
        {filter => filter === "open" ? <TestnetPositions key={pairValue} positions={walletOrders.open} owner={wallet.address}
          base={base} quote={quote} baseScale={baseScale} quoteScale={quoteScale} supported={hasSettlementPrecision}
          index={index} loading={chainLoading} priceLoading={priceLoading} error={Boolean(loadError)}
          market={market} deployment={deployment} pair={pair} pending={pending} onSettle={onSettle} />
          : walletOrders[filter].length === 0 ? (
          <div className="options-orders-empty"><strong>{filter === "unfilled" ? "No unfilled orders" : "No trade history yet"}</strong></div>
        ) : (
          <TestnetOrders records={walletOrders[filter]} history={filter === "history"} owner={wallet.address}
            base={base} quote={quote} baseScale={baseScale} quoteScale={quoteScale} market={market}
            contractId={deployment.contractId} pending={pending} onCancel={onCancel} />
        )}
      </MyOrders> : <WalletOrdersGate isConnecting={wallet.isConnecting} isReady={wallet.isReady} onConnect={connect} />}
      {ticket && !maker && <OptionOrderDrawer
        open={!closing} closing={closing} onClose={close} onExitComplete={finishClose}
        dismissOnOutside={!pending}
        title={pairLabel + " · " + displayStrike}
        subtitle={<TestnetExpirySubtitle expiry={expiry} loading={expiryLoading} showTime={hasMultipleExpiries(expiryPresets.indexOf(expiry))} />}
        side={side} activeTab={activeTab} setActiveTab={setActiveTab} onSubmit={onSubmit}
        greeks={<section className="option-greeks-panel">
          <div className="option-section-heading"><h3>Position Greeks</h3><p>Unavailable on Testnet</p></div>
        </section>}
        footer={<OptionOrderSubmit type="submit" form="option-trade-panel" disabled={pending || activeTab !== "trade"}
          aria-busy={pending}>
          {pending ? "Submitting…" : "Place " + mode + " order"}
        </OptionOrderSubmit>}
      >
        <OptionOrderSideToggle mode={mode} disabled={pending} onChange={value => onChange("side", value === "buy" ? "Buy" : "Sell")} />
        <OptionContractBuilder pair={<OptionsAssetPairSelector label="Order asset pair" value={pairValue} variant="segmented"
          pairs={pairOptions} disabled={!catalogReady || pending} onChange={onPairChange} />}
          side={side} onSideChange={value => onChange("kind", value === "call" ? "Call" : "Put")}
          strikeField={<OptionStrikeField quote={quote}>
            <OptionDecimalInput disabled={pending} minimumDigits={optionsStrikeDigits(base)}
              value={form.strike} onValueChange={value => onChange("strike", value)} />
          </OptionStrikeField>}
          expiryControl={<OptionsExpiryCalendar expiries={expiryPresets} value={expiry} loading={expiryLoading}
            onChange={value => onChange("expiry", String(value))} disabled={pending || Boolean(loadError)} />}
          disabled={pending} />
        <OptionSettlementField label="Limit Price" asset={`${quote} / ${base}`}>
          <OptionDecimalInput className="trade-number" minimumDigits={2} aria-label={`Limit Price (${quote} / ${base})`}
            value={unitPremium} onValueChange={onPremiumChange} disabled={pending} />
        </OptionSettlementField>
        <OptionSettlementField label="Amount" asset={base}>
          <OptionDecimalInput className="trade-number" minimumDigits={0} aria-label={`Amount (${base})`}
            placeholder="0.00" value={form.amount} onValueChange={value => onChange("amount", value)} disabled={pending} />
        </OptionSettlementField>
        <OptionTimeInForceField value={timeInForce} onChange={onTimeInForceChange} disabled={pending} />
        <OptionTradeInformationTabs tradeView={tradeView} setTradeView={setTradeView} />
        {tradeView === "summary" ? (
          <OptionOrderSummary title={`${form.side} ${amountDisplay} ${base} ${displayStrike} ${form.kind}`}>
            <div><dt>Size</dt><dd>{amountDisplay} {base}</dd></div>
            <OptionTimeInForceSummary value={timeInForce} />
            <div><dt>Limit Price</dt><dd>{formatOptionsDecimal(unitPremium, 2) || "—"} {quote} / {base}</dd></div>
            <div><dt>Total Premium</dt>
              <dd title={totalPremium ? formatOptionsAmount(totalPremium, quoteScale) + " " + quote : undefined}>{premiumDisplay} {quote}</dd>
            </div>
            <div><dt>Network fee</dt><dd>— XLM</dd></div>
            <div className="option-summary-total"><dt>Escrow at submission</dt><dd>{settlement} {settlementAsset}</dd></div>
          </OptionOrderSummary>
        ) : (
          <OptionProfitSimulation base={base} quote={quote} side={side} mode={mode}
            currentPrice={currentPrice} settlesInBase={side === "call"}
            collateral={settlement === "—" ? undefined : `${settlement} ${settlementAsset}`}
            payoff={terms && hasSettlementPrecision ? testnetOptionPayoff(terms, quoteScale) : undefined} />
        )}
        {drawerFeedback && <OptionsInlineFeedback feedback={drawerFeedback} />}
      </OptionOrderDrawer>}
      {maker && <TestnetFillDrawer
        maker={maker} orderChoices={orderChoices} mode={fillMode} pairLabel={pairLabel} base={base} quote={quote} baseScale={baseScale} quoteScale={quoteScale}
        open={!closing} closing={closing} onClose={close} onExitComplete={finishClose} pending={pending}
        activeTab={activeTab} setActiveTab={setActiveTab} tradeView={tradeView} setTradeView={setTradeView}
        currentPrice={currentPrice} hasSettlementPrecision={hasSettlementPrecision}
        otherQuote={otherQuote && (() => openTicket(otherQuote))}
        feedback={fillFeedback} waiting={waiting} filled={filled}
        canFill={Boolean(keeperCounter || !ownMaker && (makerAvailable || makerExpired))} connected={wallet.isAuthenticated}
        ownOrder={ownMaker}
        onFill={() => onFill(maker)}
        onMatch={keeperCounter && !filled ? () => onMatch(maker, keeperCounter) : undefined}
        matchId={keeperCounter?.id}
        useMatchAsPrimary={Boolean(keeperCounter && (ownCounter || maker.trader === wallet.address))}
      />}
    </div>
  );
}
