"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  CUSTOM_OPTIONS_EXPIRY as CUSTOM_EXPIRY, OPTIONS_PAGE_SIZE, compatibleOrders,
  formatOptionsAmount, formatOptionsAmountDisplay, formatOptionsExpiry as expiryLabel, optionEscrow,
  optionsDisplayPrice, optionsPairId, optionsTotalPremium, parseOptionsAmount, parseOptionsExpiry,
  type Kind, type OptionsIndex, type LedgerOrder, type OptionTerms, type OptionsDeployment,
  OPTIONS_STRIKE_DECIMALS, type OptionsMarket, type Side, type TestnetOptionsPair,
} from "./options-model";
import type { OptionsCall } from "./options-contract";
import { formatOptionsPrice, formatOptionsStrike, formatOptionsTokenAmount } from "./financial-format";
import { OptionsInlineFeedback, type OptionsFeedback } from "./options-feedback";
import { DEFAULT_OPTION_TIME_IN_FORCE, type OptionTimeInForce } from "./options-market";
import { OptionDecimalInput } from "./option-detail-drawer";
import { OptionsWorkspace } from "./options-workspace";
import { TestnetOptionsWorkspace } from "./testnet-options-workspace";
import { optionsDeployment } from "./runtime-config";
import { spotAssetDecimals } from "./spot-utils";
import { STELLAR_NETWORKS, type StellarNetworkId } from "./stellar-network";
import { useWallet } from "./wallet-provider";

export type OrderForm = { side: Side; kind: Kind; amount: string; strike: string; premium: string; expiry: string };
export type NewOrderTerms = Pick<OrderForm, "side" | "kind" | "strike">;
const EMPTY_ORDER: OrderForm = { side: "Buy", kind: "Call", amount: "", strike: "", premium: "", expiry: "" };
const BOOK_INTERVAL = 15_000;
const PRICE_INTERVAL = 30_000;
const TESTNET_WALLET_WARNING = "Switch your wallet to Stellar Testnet.";
const actionFeedback = {
  Order: { error: "Order could not be placed", confirmation: "The order was accepted by the Options contract." },
  Cancellation: { error: "Order could not be cancelled", confirmation: "The order’s escrow was returned to your wallet." },
  Settlement: { error: "Position could not be settled", confirmation: "The position is now in your order history." },
  Fill: { error: "Orders could not be matched", confirmation: "Your position is now open." },
  Match: { error: "Orders could not be matched", confirmation: "The matched orders have opened a position." },
} as const;
// Testnet provides the underlying price, but has no volatility input for Black–Scholes.
const DEFAULT_TESTNET_PREMIUM = "1.0";
type OptionsApi = typeof import("./options-contract");
type OptionsServer = ReturnType<OptionsApi["optionsRpc"]>;
type TestnetCatalog = { contractId: string; now: number; pairs: TestnetOptionsPair[] };
type TestnetSelection = { pairId: string; expiry: string };
export type TestnetFillReceipt = {
  makerId: number;
  transactionUrl: string;
} & ({ status: "waiting"; orderId?: number } | { status: "filled"; positionId?: number });
type OptionsActionResult = Awaited<ReturnType<OptionsApi["submitOptionsCall"]>>;
type DraftIssue = Pick<OptionsFeedback, "title" | "text">;
function amount(value: bigint, asset: string) {
  return formatOptionsTokenAmount(value, asset) + " " + asset;
}

function errorMessage(error: unknown) {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : "Something went wrong. Try again.";
}

function draftDecimal(input: string) {
  return input.trim().replace(/^\.(?=\d)/, "0.").replace(/(\d)\.$/, "$1");
}

function orderDraft(form: OrderForm, expiry: number, base: string, quote: string, baseScale: number, quoteScale: number,
  unitPremium?: string,
) {
  let amount: bigint | undefined;
  let totalPremium: bigint | undefined;
  let title = form.amount.trim() ? "Invalid amount" : "Amount required";
  try {
    if (!form.amount.trim()) throw new Error(`Enter an amount in ${base}.`);
    amount = parseOptionsAmount(draftDecimal(form.amount), baseScale, "Amount");
    title = unitPremium === undefined ? "Invalid premium" : "Invalid limit price";
    if (!(unitPremium ?? form.premium).trim()) {
      title = unitPremium === undefined ? "Premium required" : "Limit price required";
      throw new Error(unitPremium === undefined ? `Enter a total limit premium in ${quote}.` : `Enter a limit price in ${quote} per ${base}.`);
    }
    totalPremium = unitPremium !== undefined
      ? optionsTotalPremium(unitPremium, amount, baseScale, quoteScale)
      : parseOptionsAmount(draftDecimal(form.premium), quoteScale, "Total premium");
    title = form.strike.trim() ? "Invalid strike price" : "Strike price required";
    if (!form.strike.trim()) throw new Error(`Enter a strike price in ${quote} per ${base}.`);
    const terms: OptionTerms = {
      side: form.side, kind: form.kind, expiry, amount, premium: totalPremium,
      strike: parseOptionsAmount(draftDecimal(form.strike), 14, "Strike"),
    };
    title = "Invalid escrow amount";
    return { amount, totalPremium, terms, escrow: optionEscrow(terms) };
  } catch (error) {
    return { amount, totalPremium, error: { title, text: errorMessage(error) } };
  }
}

export function NetworkOptionsWorkspace() {
  const { network } = useWallet();
  const deployment = useMemo(() => optionsDeployment(network), [network]);
  return deployment
    ? <LiveOptionsWorkspace key={network + deployment.contractId} network={network} deployment={deployment} />
    : <OptionsWorkspace />;
}

function LiveOptionsWorkspace({ network, deployment }: { network: StellarNetworkId; deployment: OptionsDeployment }) {
  const wallet = useWallet();
  const owner = wallet.isAuthenticated ? wallet.address : undefined;
  const [snapshot, setMarket] = useState<{ pairId: string; market: OptionsMarket }>();
  const [price, setReferencePrice] = useState<{ pairId: string; source?: string; index?: OptionsIndex }>();
  const [marketError, setLoadError] = useState("");
  const [catalog, setCatalog] = useState<{ revision: number; result?: TestnetCatalog; error?: string }>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [selection, setSelection] = useState<TestnetSelection>();
  const [refresh, setRefresh] = useState(0);
  const [depth, setDepth] = useState(OPTIONS_PAGE_SIZE);
  const [form, setForm] = useState<OrderForm & { awaitingStrike?: boolean }>(EMPTY_ORDER);
  const [testnetPremium, setTestnetPremium] = useState(DEFAULT_TESTNET_PREMIUM);
  const [timeInForce, setTimeInForce] = useState<OptionTimeInForce>(DEFAULT_OPTION_TIME_IN_FORCE);
  const [customExpiry, setCustomExpiry] = useState("");
  const [pending, setPending] = useState(false);
  const [pageFeedback, setPageFeedback] = useState<OptionsFeedback>();
  const [drawerFeedback, setDrawerFeedback] = useState<OptionsFeedback>();
  const [fillReceipt, setFillReceipt] = useState<TestnetFillReceipt & { owner: string; pairId: string }>();
  const busy = useRef(false);
  const session = useRef<{ owner?: string; network: StellarNetworkId } | null>(null);
  const observedExpiries = useRef(new Set(deployment.expiries));
  const expiryScanLedger = useRef(0);
  const marketRead = useRef<Promise<void> | undefined>(undefined);
  const formTop = useRef<HTMLHeadingElement>(null);
  const { explorerBaseUrl, name } = STELLAR_NETWORKS[network];
  const selectedPair = catalog?.result?.pairs.find(pair => optionsPairId(pair) === selection?.pairId);
  const pairId = selectedPair ? optionsPairId(selectedPair) : "";
  const market = snapshot?.pairId === pairId ? snapshot.market : undefined;
  const index = price?.pairId === pairId ? price.index : undefined;
  const referencePrice = index?.value;
  const catalogReady = network !== "testnet" || catalog?.revision === catalogRevision && Boolean(catalog.result);
  const loadError = catalog?.error || marketError;
  const base = selectedPair?.baseAsset;
  const quote = selectedPair?.quoteAsset;
  const baseScale = base ? spotAssetDecimals(base) : 7;
  const quoteScale = quote ? spotAssetDecimals(quote) : 7;

  useEffect(() => {
    session.current = { owner, network };
    return () => { session.current = null; };
  }, [network, owner]);

  useEffect(() => {
    if (network !== "testnet") return;
    const controller = new AbortController();
    const refreshCatalog = () => setCatalogRevision(value => value + 1);
    window.addEventListener("focus", refreshCatalog);
    async function discover() {
      try {
        const response = await fetch("/api/options/testnet", { cache: "no-store", signal: controller.signal });
        const result = await response.json() as TestnetCatalog & { error?: string };
        if (!response.ok || result.contractId !== deployment.contractId) {
          throw new Error(result.error || "The Options discovery contract does not match this deployment.");
        }
        if (controller.signal.aborted) return;
        setSelection(current => {
          const pair = result.pairs.find(pair => optionsPairId(pair) === current?.pairId) ?? result.pairs[0];
          if (!pair) return undefined;
          const pairId = optionsPairId(pair);
          const upcoming = pair.expiries.filter(expiry => expiry > result.now).sort((a, b) => a - b);
          return {
            pairId,
            expiry: current?.pairId === pairId && upcoming.includes(Number(current.expiry))
              ? current.expiry : String(upcoming[0] ?? ""),
          };
        });
        setCatalog({ revision: catalogRevision, result });
      } catch (error) {
        if (!controller.signal.aborted) {
          setCatalog(previous => ({ revision: catalogRevision, result: previous?.result, error: errorMessage(error) }));
        }
      }
    }
    void discover();
    return () => {
      controller.abort();
      window.removeEventListener("focus", refreshCatalog);
    };
  }, [network, deployment.contractId, catalogRevision]);

  useEffect(() => {
    if (network === "testnet" && !selectedPair) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let priceRead: { key: string; started: number } | undefined;
    let previousOrders: LedgerOrder[] | undefined;
    async function load() {
      // A snapshot started before a confirmation cannot satisfy its refresh.
      await marketRead.current;
      if (signal.aborted) return;
      const task = read();
      marketRead.current = task;
      await task;
      if (!signal.aborted) timer = window.setTimeout(() => void load(), BOOK_INTERVAL);
    }
    async function read() {
      try {
        const api = await import("./options-contract");
        if (signal.aborted) return;
        const server = api.optionsRpc(network);
        const config = api.readOptionsMarketConfig(server, network, deployment.contractId, selectedPair);
        const discovery = network === "testnet" ? Promise.resolve([]) :
          api.discoverOptionsExpiries(server, deployment.contractId, network, expiryScanLedger.current).then(result => {
          if (!signal.aborted) {
            for (const expiry of result.expiries) observedExpiries.current.add(expiry);
            expiryScanLedger.current = result.lastLedger;
          }
          return result.expiries;
        });
        // Price only needs the instance. The book and expiry scans can finish independently.
        void config.then(settings => {
          if (signal.aborted) return;
          const key = settings.oracle + ":" + settings.chainlink;
          const started = performance.now();
          if (priceRead?.key === key && started - priceRead.started < PRICE_INTERVAL) return;
          setReferencePrice(previous => previous?.pairId === pairId && previous.source === key ? previous : { pairId, source: key });
          const request = { key, started };
          priceRead = request;
          void api.readOptionsReferencePrice(server, network, settings, selectedPair).then(observation => {
            if (signal.aborted || priceRead !== request) return;
            const index = optionsDisplayPrice(observation, Math.floor(Date.now() / 1000)) ? observation : undefined;
            setReferencePrice({ pairId, source: key, index });
            const value = index?.value;
            if (value && value > 0) {
              setForm(previous => previous.awaitingStrike
                ? { ...previous, strike: formatOptionsAmountDisplay(value, 14), awaitingStrike: false }
                : previous);
            }
          }).catch(() => {
            if (signal.aborted || priceRead !== request) return;
            // Only reuse a previous observation from this pair and oracle on read failure.
            setReferencePrice(previous => previous?.pairId === pairId && previous.source === key && previous.index
              ? { ...previous, index: { ...previous.index, maxAge: 0 } } : { pairId, source: key });
          });
        }).catch(() => {
          if (!signal.aborted && network === "testnet") {
            setReferencePrice(previous => previous?.pairId === pairId ? previous : { pairId });
          }
        });
        const snapshot = await api.readOptionsMarket(server, network, {
          ...deployment, expiries: [...observedExpiries.current],
        }, config, discovery, depth, signal, selectedPair, previousOrders);
        if (signal.aborted) return;
        if (selectedPair) previousOrders = snapshot.orders;
        if (network === "mainnet") for (const expiry of snapshot.expiries) observedExpiries.current.add(expiry);
        setMarket({ pairId, market: snapshot });
        setLoadError("");
      } catch (error) {
        if (!signal.aborted) setLoadError(errorMessage(error));
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [deployment, network, depth, refresh, pairId, selectedPair]);

  const now = Math.max(catalog?.result?.now ?? 0, market?.now ?? 0);
  const expiryPresets = selectedPair?.expiries.filter(expiry => expiry > now).sort((a, b) => a - b) ?? [];
  const expiryChoice = network === "testnet"
    ? selection && expiryPresets.includes(Number(selection.expiry)) ? selection.expiry : String(expiryPresets[0] ?? "")
    : form.expiry || String(market?.expiries[0] ?? CUSTOM_EXPIRY);
  const expiry = expiryChoice === CUSTOM_EXPIRY ? parseOptionsExpiry(customExpiry) : Number(expiryChoice);
  const ownOrders = owner ? (market?.orders ?? []).filter(order => order.trader === owner) : [];
  const ownPositions = owner ? (market?.positions ?? []).filter(position => position.buyer === owner || position.seller === owner) : [];
  const book = market?.orders.filter(order => order.status === "Open" && order.expiry > market.now) ?? [];
  const canMatch = Boolean(owner && market?.matchers.includes(owner));
  const trading = Boolean(market?.activePair && !market.paused && !loadError && catalogReady);
  const unitPremium = network === "testnet" ? testnetPremium : undefined;
  const draft = orderDraft(form, expiry ?? 0, base?.code ?? "XLM", quote?.code ?? "USDC", baseScale, quoteScale, unitPremium);
  const issuer = STELLAR_NETWORKS[network].usdcIssuer;
  function checkTestnetDraft(order: { terms?: OptionTerms; escrow?: ReturnType<typeof optionEscrow>; error?: DraftIssue }, expiration: number | undefined): DraftIssue | undefined {
    if (loadError) return { title: "Options data unavailable", text: "The Options contract could not be read. " + loadError };
    if (!catalogReady || !market) return { title: "Market data is loading", text: "Try placing the order again shortly." };
    if (market.paused) return { title: "Trading paused", text: "New orders are paused on the Options contract." };
    if (!market.activePair) return { title: "Pair unavailable", text: "This pair is disabled on the Options contract." };
    if (!expiration || !expiryPresets.includes(expiration)) {
      return { title: "Expiry required", text: "Select an enabled option expiry before placing an order." };
    }
    if (!base || !quote) return { title: "Token details unavailable", text: "Token metadata is unavailable for this pair." };
    // The contract applies its strike directly to integer token amounts for collateral and settlement.
    if (baseScale !== quoteScale) return { title: "Unsupported pair precision",
      text: "This pair uses different token precisions, which the Options contract cannot settle at the displayed strike." };
    if (!owner) return { title: "Wallet connection required", text: "Connect your wallet to place an order." };
    if (order.error) return order.error;
    if (wallet.balanceStatus === "error") {
      return { title: "Balance check failed", text: wallet.balanceError || "Testnet balances could not be loaded." };
    }
    if (wallet.balanceStatus !== "success") return { title: "Balance check in progress", text: "Checking Testnet balances…" };
    const { terms, escrow } = order;
    if (!terms || !escrow) return;
    if (!wallet.getBalance("XLM")) return { title: "XLM required for fees", text: "Fund your wallet with Testnet XLM to pay network fees." };
    if (quote.kind === "classic" && wallet.getBalance(quote.code, quote.issuer) === undefined) {
      return { title: `${quote.code} trustline required`, text: terms.side === "Sell" && terms.kind === "Call"
        ? `Add the Testnet ${quote.code} trustline in your wallet to receive the premium.`
        : `Add the Testnet ${quote.code} trustline in your wallet to fund this order.` };
    }
    const asset = escrow.asset === "XLM" ? base : quote;
    const available = asset.kind === "contract" ? undefined : wallet.getBalance(asset.code, asset.issuer);
    if (asset.kind === "classic" && available === undefined) {
      return { title: `${asset.code} trustline required`, text: `Add the Testnet ${asset.code} trustline in your wallet to fund this order.` };
    }
    if (available !== undefined && Number(formatOptionsAmount(escrow.amount, spotAssetDecimals(asset))) > available) {
      return { title: `Insufficient ${asset.code} balance`, text: `There is not enough ${asset.code} for this escrow.` };
    }
  }
  function update<K extends keyof OrderForm>(key: K, value: OrderForm[K]) {
    if (network === "testnet" && key === "expiry") {
      if (!catalog?.error && expiryPresets.includes(Number(value))) setSelection({ pairId, expiry: value });
      return;
    }
    if (key === "strike" && !new RegExp(`^\\d*(?:\\.\\d{0,${OPTIONS_STRIKE_DECIMALS}})?$`).test(value)) return;
    setForm(previous => ({ ...previous, [key]: value, awaitingStrike: key === "strike" ? false : previous.awaitingStrike }));
  }

  function applyOrderTerms(order: LedgerOrder) {
    setForm({
      side: order.side === "Buy" ? "Sell" : "Buy",
      kind: order.kind, expiry: String(order.expiry),
      amount: formatOptionsAmount(order.amount, baseScale),
      strike: formatOptionsAmount(order.strike, 14),
      premium: formatOptionsAmount(order.premium, quoteScale),
    });
    formTop.current?.focus();
  }

  function startOrder(terms?: NewOrderTerms) {
    setDrawerFeedback(undefined);
    const strike = terms?.strike ?? (referencePrice && referencePrice > 0 ? formatOptionsAmountDisplay(referencePrice, 14) : "");
    setForm({ ...EMPTY_ORDER, ...terms, strike, awaitingStrike: !strike });
    setTestnetPremium(DEFAULT_TESTNET_PREMIUM);
    setTimeInForce(DEFAULT_OPTION_TIME_IN_FORCE);
  }

  async function transact(label: keyof typeof actionFeedback,
    makeCalls: (account: string, api: OptionsApi, server: OptionsServer) => OptionsCall[] | Promise<OptionsCall[]>,
    options: { drawer?: boolean; onConfirmed?: (account: string, result: OptionsActionResult) => void } = {},
  ) {
    if (busy.current) return;
    if (!owner) {
      await wallet.connect();
      return;
    }
    busy.current = true;
    setPending(true);
    const setFeedback = options.drawer ? setDrawerFeedback : setPageFeedback;
    setFeedback(undefined);
    let hash: string | undefined;
    let confirmed: OptionsActionResult | undefined;
    const assertSession = () => {
      if (session.current?.owner !== owner || session.current.network !== network) {
        throw new Error("The wallet or network changed. Review the action again.");
      }
    };
    try {
      const api = await import("./options-contract");
      assertSession();
      if (network === "testnet") {
        const walletNetwork = await wallet.refreshOptionsWalletNetwork();
        if (walletNetwork && walletNetwork !== STELLAR_NETWORKS[network].passphrase) {
          setFeedback({ title: "Wallet network mismatch", text: TESTNET_WALLET_WARNING, tone: "warning" });
          return;
        }
        assertSession();
      }
      const server = api.optionsRpc(network);
      const calls = await makeCalls(owner, api, server);
      for (const call of calls) {
        assertSession();
        const result = await api.submitOptionsCall(server, network, owner, call, wallet.signTransaction, submitted => {
          hash = submitted;
        }, assertSession);
        hash = result.hash;
        confirmed = result;
      }
      if (confirmed) {
        if (options.onConfirmed) options.onConfirmed(owner, confirmed);
        else setFeedback({ title: label + " confirmed on " + name, text: actionFeedback[label].confirmation, tone: "success",
          transactionUrl: explorerBaseUrl + "/tx/" + confirmed.hash });
      }
      void wallet.refreshBalances().catch(() => undefined);
    } catch (error) {
      setFeedback({ title: actionFeedback[label].error, text: errorMessage(error), tone: "error",
        transactionUrl: hash && explorerBaseUrl + "/tx/" + hash });
    } finally {
      busy.current = false;
      setPending(false);
      if (hash) setRefresh(value => value + 1);
    }
  }

  async function validateTestnetSeries(api: OptionsApi, server: OptionsServer, pair: TestnetOptionsPair, expiration: number) {
    const [enabled, ledger] = await Promise.all([
      api.readOptionsSupport(server, network, deployment.contractId, pair, expiration), api.readOptionsLedgerTime(server),
    ]);
    if (expiration <= ledger) throw new Error("This expiry has passed. Select an upcoming date.");
    if (!enabled) {
      setCatalogRevision(value => value + 1);
      throw new Error("The contract has not enabled this pair and expiry.");
    }
    return ledger;
  }

  function submitFill(maker: LedgerOrder) {
    if (!selectedPair || busy.current) return;
    if (market && maker.expiry <= market.now) {
      setDrawerFeedback({ title: "Order expired", text: "This option has expired. Choose an upcoming order to fill.", tone: "error" });
      return;
    }
    if (!owner) { void wallet.connect(); return; }
    if (maker.trader === owner) {
      setDrawerFeedback({ title: "Order belongs to you", text: "You can't fill your own order.", tone: "error" });
      return;
    }
    // The deployed matcher requires the entire order size and an equal or crossing premium.
    const terms: OptionTerms = { expiry: maker.expiry, kind: maker.kind, amount: maker.amount,
      strike: maker.strike, premium: maker.premium, side: maker.side === "Sell" ? "Buy" : "Sell" };
    let issue: DraftIssue | undefined;
    try { issue = checkTestnetDraft({ terms, escrow: optionEscrow(terms) }, terms.expiry); }
    catch (error) { issue = { title: "Invalid escrow amount", text: errorMessage(error) }; }
    if (issue) { setDrawerFeedback({ ...issue, tone: "error" }); return; }
    void transact("Order", async (account, api, server) => {
      const [current, ledger] = await Promise.all([
        api.readOptionsOrder(server, deployment.contractId, selectedPair, maker.id),
        validateTestnetSeries(api, server, selectedPair, maker.expiry),
      ]);
      if (!current || current.status !== "Open" || current.expiry <= ledger || current.trader === account
        || current.side !== maker.side || current.kind !== maker.kind || current.strike !== maker.strike
        || current.amount !== maker.amount || current.premium !== maker.premium || current.expiry !== maker.expiry) {
        setRefresh(value => value + 1);
        throw new Error("This order is no longer available. Choose another price in the options chain.");
      }
      return [api.createOptionCall(deployment.contractId, network, account, terms, selectedPair)];
    }, { drawer: true, onConfirmed: (account, result) => {
      const transactionUrl = explorerBaseUrl + "/tx/" + result.hash;
      setFillReceipt({ status: "waiting", owner: account, pairId, makerId: maker.id, orderId: result.id, transactionUrl });
    } });
  }

  function matchTestnetOrders(maker: LedgerOrder, counter: LedgerOrder) {
    if (!selectedPair || !canMatch || !trading) return;
    void transact("Fill", async (account, api, server) => {
      const [current, opposite, ledger] = await Promise.all([
        api.readOptionsOrder(server, deployment.contractId, selectedPair, maker.id),
        api.readOptionsOrder(server, deployment.contractId, selectedPair, counter.id),
        validateTestnetSeries(api, server, selectedPair, maker.expiry),
      ]);
      if (!current || !opposite || !compatibleOrders(current, opposite, ledger)) {
        setRefresh(value => value + 1);
        throw new Error("These orders are no longer available to match.");
      }
      return [api.matchOptionsCall(deployment.contractId, account, maker.id, counter.id)];
    }, { drawer: true, onConfirmed: (account, result) => {
      const transactionUrl = explorerBaseUrl + "/tx/" + result.hash;
      setFillReceipt({ status: "filled", owner: account, pairId, makerId: maker.id, positionId: result.id, transactionUrl });
    } });
  }

  function submitOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) return;
    if (network === "testnet") {
      if (timeInForce !== DEFAULT_OPTION_TIME_IN_FORCE) {
        setDrawerFeedback({ title: "Time in Force unavailable", text: "Choose Good Till Cancelled to place this order.", tone: "error" });
        return;
      }
      const issue = checkTestnetDraft(draft, expiry);
      if (issue) {
        setDrawerFeedback({ ...issue, tone: "error" });
        if (wallet.balanceStatus === "error") void wallet.refreshBalances().catch(() => undefined);
        return;
      }
    }
    void transact("Order", async (account, api, server) => {
      if (!market || !trading) throw new Error("Trading is unavailable for this pair.");
      if (!expiry || expiry <= market.now || (network === "testnet" && !expiryPresets.includes(expiry))) {
        throw new Error(network === "testnet" ? "Select one of the upcoming option expiries." : "Enter a future expiry in UTC, including seconds.");
      }
      if (!draft.terms) throw new Error(draft.error?.text);
      const terms = draft.terms;
      if (network === "mainnet") {
        const required = optionEscrow(terms);
        const available = wallet.getBalance(required.asset, required.asset === "USDC" ? issuer : undefined);
        if (available !== undefined && Number(formatOptionsAmount(required.amount)) > available) {
          throw new Error("There is not enough " + required.asset + " for this escrow.");
        }
        if (terms.side === "Sell" && terms.kind === "Call" && wallet.balanceStatus === "success"
          && wallet.getBalance("USDC", issuer) === undefined) {
          throw new Error("Add the USDC trustline in your wallet before selling a call so it can receive the premium.");
        }
      }
      if (selectedPair) await validateTestnetSeries(api, server, selectedPair, expiry);
      else if (!await api.isOptionsExpiryEnabled(server, deployment, network, expiry)) throw new Error("The contract has not enabled this expiry.");
      if (!selectedPair) observedExpiries.current.add(expiry);
      return [api.createOptionCall(deployment.contractId, network, account, terms, selectedPair)];
    }, { drawer: network === "testnet" });
  }

  const visibleFeedback = loadError
    ? { title: "Options data unavailable", text: "Could not read the Options contract. " + loadError, tone: "error" as const }
    : pageFeedback;

  if (network === "testnet") {
    return <TestnetOptionsWorkspace
      key={owner ?? "disconnected"}
      deployment={deployment} index={index} wallet={wallet} market={market} loadError={loadError}
      pairs={catalog?.result?.pairs ?? []} pair={selectedPair} catalogReady={catalogReady}
      expiryLoading={!catalog}
      priceLoading={!catalog || Boolean(selectedPair && price?.pairId !== pairId)}
      chainLoading={!market && !loadError && (!catalog?.result || Boolean(selectedPair))}
      book={book} ownOrders={ownOrders} ownPositions={ownPositions}
      trading={trading} canMatch={canMatch} pending={pending} draft={draft} onStartOrder={startOrder}
      pageFeedback={visibleFeedback} drawerFeedback={drawerFeedback}
      fillReceipt={fillReceipt && fillReceipt.owner === owner && fillReceipt.pairId === pairId ? fillReceipt : undefined}
      onClearDrawerFeedback={() => setDrawerFeedback(undefined)}
      form={form} unitPremium={testnetPremium} onPremiumChange={setTestnetPremium}
      timeInForce={timeInForce} onTimeInForceChange={setTimeInForce}
      expiryChoice={expiryChoice} expiryPresets={expiryPresets}
      onChange={update} onSubmit={submitOrder} onFill={submitFill}
      onPairChange={nextId => {
        if (nextId === pairId) return;
        const next = catalog?.result?.pairs.find(pair => optionsPairId(pair) === nextId);
        if (!next || !catalogReady) return;
        setSelection({ pairId: nextId, expiry: "" });
        setForm({ ...EMPTY_ORDER, awaitingStrike: true });
        setTestnetPremium(DEFAULT_TESTNET_PREMIUM);
        setLoadError("");
        setPageFeedback(undefined);
      }}
      onLoadMore={() => setDepth(value => value + OPTIONS_PAGE_SIZE)}
      onCancel={id => void transact("Cancellation", (account, api) => [api.cancelOptionCall(deployment.contractId, account, id)])}
      onMatch={matchTestnetOrders}
      onSettle={position => market && selectedPair && void transact("Settlement", (_, api, server) =>
        api.optionsSettlementCalls(server, network, deployment, market, position, selectedPair))}
    />;
  }

  return (
    <div className="live-options">
      <div className="options-page-header">
        <div className="options-title-block">
          <h1>Options</h1>
          <p>XLM / USDC · Stellar {name}</p>
        </div>
        <dl className="options-market-summary">
          <div><dt>Chainlink reference</dt><dd>{referencePrice === undefined ? "—" : formatOptionsPrice(referencePrice, "XLM") + " USDC"}</dd></div>
        </dl>
      </div>
      {market && !market.activePair && <OptionsInlineFeedback feedback={{ tone: "warning", title: "Pair unavailable", text: "XLM / USDC is disabled on this Options contract." }} />}
      {market?.paused && <OptionsInlineFeedback feedback={{ tone: "warning", title: "Trading paused", text: "New orders and matching are paused. Open orders can still be cancelled." }} />}
      <div className="live-options-grid">
        <section className="live-options-panel" aria-labelledby="live-options-book">
          <header><h2 id="live-options-book">Open orders</h2><button type="button" className="trade-button trade-button--secondary" onClick={() => setRefresh(value => value + 1)}>Refresh</button></header>
          {market && book.length === 0 && <p>No open orders in the loaded history.</p>}
          {book.length > 0 && <div className="live-options-table" tabIndex={0} role="region" aria-label="Open options orders">
            <table><thead><tr><th scope="col">Order</th><th scope="col">Expiry</th><th scope="col">Size</th><th scope="col">Strike</th><th scope="col">Premium</th><th scope="col">Action</th></tr></thead>
              <tbody>{book.map(order => {
                const counter = market && canMatch ? book.find(candidate => compatibleOrders(order, candidate, market.now)
                  && market.expiries.includes(candidate.expiry)) : undefined;
                return <tr key={order.id}><th scope="row">#{order.id} {order.side} {order.kind}</th>
                  <td>{expiryLabel(order.expiry)}</td><td>{amount(order.amount, "XLM")}</td>
                  <td>{formatOptionsStrike(order.strike, "XLM")}</td><td>{amount(order.premium, "USDC")}</td>
                  <td><div className="live-options-actions">
                    {owner !== order.trader && <button type="button" className="trade-button trade-button--secondary" disabled={pending || !trading || !market?.expiries.includes(order.expiry)} onClick={() => applyOrderTerms(order)}>Use terms</button>}
                    {counter && <button type="button" className="trade-button trade-button--secondary" disabled={pending || !trading} onClick={() => void transact("Match", (account, api) => [api.matchOptionsCall(deployment.contractId, account, order.id, counter.id)])}>Match with #{counter.id}</button>}
                  </div></td></tr>;
              })}</tbody></table>
          </div>}
          {market?.hasMore && <button type="button" className="trade-button trade-button--secondary" disabled={pending} onClick={() => setDepth(value => value + OPTIONS_PAGE_SIZE)}>Load older orders and positions</button>}
        </section>
        <section className="live-options-panel" aria-labelledby="live-options-ticket">
          <header><h2 id="live-options-ticket" ref={formTop} tabIndex={-1}>Place order</h2></header>
          <form onSubmit={submitOrder}>
            <div className="live-options-fields">
              <label>Side<select value={form.side} onChange={event => update("side", event.target.value as Side)}><option>Buy</option><option>Sell</option></select></label>
              <label>Type<select value={form.kind} onChange={event => update("kind", event.target.value as Kind)}><option>Call</option><option>Put</option></select></label>
              <label className="is-wide">Expiry<select value={expiryChoice} onChange={event => update("expiry", event.target.value)}>
                {[...new Set([...(market?.expiries ?? []), ...(form.expiry && form.expiry !== CUSTOM_EXPIRY ? [Number(form.expiry)] : [])])].map(value => <option key={value} value={value}>{expiryLabel(value)}</option>)}
                <option value={CUSTOM_EXPIRY}>Enter expiry in UTC</option>
              </select></label>
              {expiryChoice === CUSTOM_EXPIRY && <label className="is-wide">Exact expiry in UTC<input value={customExpiry} placeholder="YYYY-MM-DD HH:mm:ss" onChange={event => setCustomExpiry(event.target.value)} /></label>}
              <label>Size (XLM)<OptionDecimalInput minimumDigits={0} value={form.amount} onValueChange={value => update("amount", value)} required /></label>
              <label>Strike (USDC / XLM, up to 4 decimals)<OptionDecimalInput minimumDigits={4} value={form.strike} onValueChange={value => update("strike", value)} required /></label>
              <label className="is-wide">Total premium (USDC)<OptionDecimalInput minimumDigits={2} value={form.premium} onValueChange={value => update("premium", value)} required /></label>
            </div>
            {draft.escrow && <p className="live-options-escrow">Escrow at submission <strong>{amount(draft.escrow.amount, draft.escrow.asset)}</strong></p>}
            {owner
              ? <button type="submit" className="trade-button trade-button--primary" disabled={!trading || pending}>Place order</button>
              : <button type="button" className="trade-button trade-button--primary" disabled={!wallet.isReady || wallet.isConnecting} onClick={() => void wallet.connect()}>Connect wallet</button>}
            <p className="live-options-hint">Your order opens a position when a keeper matches it with a compatible order.</p>
          </form>
        </section>
      </div>
      {visibleFeedback && <OptionsInlineFeedback feedback={visibleFeedback} />}
      {owner && <section className="live-options-panel live-options-history" aria-labelledby="live-options-account">
        <header><h2 id="live-options-account">My options</h2></header>
        <div className="live-options-history-grid">
          <div><h3>Orders</h3>{ownOrders.length === 0 ? <p>No orders in the loaded history.</p> : <ul>{ownOrders.map(order =>
            <li key={order.id}><div><strong>#{order.id} {order.side} {order.kind}</strong><span>{order.status} · {amount(order.amount, "XLM")} · {expiryLabel(order.expiry)}</span></div>
              {order.status === "Open" && <button type="button" className="trade-button trade-button--secondary" disabled={pending} onClick={() => void transact("Cancellation", (account, api) => [api.cancelOptionCall(deployment.contractId, account, order.id)])}>Cancel #{order.id}</button>}</li>
          )}</ul>}</div>
          <div><h3>Positions</h3>{ownPositions.length === 0 ? <p>No positions in the loaded history.</p> : <ul>{ownPositions.map(position =>
            <li key={position.id}><div><strong>#{position.id} {position.buyer === owner ? "Long" : "Short"} {position.kind}</strong>
              <span>{position.status} · {amount(position.amount, "XLM")} · {expiryLabel(position.expiry)}</span>
              <span>Premium {amount(position.premium, "USDC")} · Strike {formatOptionsStrike(position.strike, "XLM")} USDC / XLM</span>
              {position.status === "Settled" && <>
                <span>Settlement price {formatOptionsPrice(position.settlementPrice, "XLM")} USDC / XLM</span>
                <span>Settlement payout {amount(position.buyer === owner ? position.buyerPayout : position.sellerPayout, position.kind === "Call" ? "XLM" : "USDC")}</span>
              </>}
            </div>{position.status === "Open" && market && position.expiry <= market.now &&
              <button type="button" className="trade-button trade-button--secondary" disabled={pending} onClick={() => void transact("Settlement", (_, api, server) => api.optionsSettlementCalls(server, network, deployment, market, position))}>Settle #{position.id}</button>}</li>
          )}</ul>}</div>
        </div>
      </section>}
    </div>
  );
}
