"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  OPTIONS_PAGE_SIZE, cancelOptionCall, compatibleOrders, createOptionCall, discoverOptionsExpiries,
  formatOptionsAmount, isOptionsExpiryEnabled, matchOptionsCall, optionEscrow, optionsRpc,
  optionsSettlementCalls, parseOptionsAmount, parseOptionsExpiry, readOptionsMarket,
  readOptionsReferencePrice, submitOptionsCall,
  type Kind, type LedgerOrder, type OptionTerms, type OptionsCall, type OptionsDeployment,
  type OptionsMarket, type Side,
} from "./options-contract";
import { OptionsWorkspace } from "./options-workspace";
import { optionsDeployment } from "./runtime-config";
import { STELLAR_NETWORKS, type StellarNetworkId } from "./stellar-network";
import { useWallet } from "./wallet-provider";

type OrderForm = { side: Side; kind: Kind; amount: string; strike: string; premium: string; expiry: string };
const EMPTY_ORDER: OrderForm = { side: "Buy", kind: "Call", amount: "", strike: "", premium: "", expiry: "" };
const CUSTOM_EXPIRY = "custom";

function expiryLabel(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

function amount(value: bigint, asset: string) {
  return formatOptionsAmount(value) + " " + asset;
}

function readTerms(form: OrderForm, expiry: number): OptionTerms {
  return {
    side: form.side, kind: form.kind, expiry,
    amount: parseOptionsAmount(form.amount, 7, "Size"),
    strike: parseOptionsAmount(form.strike, 14, "Strike"),
    premium: parseOptionsAmount(form.premium, 7, "Total premium"),
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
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
  const server = useMemo(() => optionsRpc(network), [network]);
  const [market, setMarket] = useState<OptionsMarket>();
  const [referencePrice, setReferencePrice] = useState<bigint>();
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [depth, setDepth] = useState(OPTIONS_PAGE_SIZE);
  const [form, setForm] = useState(EMPTY_ORDER);
  const [customExpiry, setCustomExpiry] = useState("");
  const [pending, setPending] = useState(false);
  const [activity, setActivity] = useState<{ text: string; hash?: string; error?: boolean }>();
  const busy = useRef(false);
  const session = useRef<{ owner?: string; network: StellarNetworkId } | null>(null);
  const observedExpiries = useRef(new Set(deployment.expiries));
  const formTop = useRef<HTMLHeadingElement>(null);
  const { explorerBaseUrl, name } = STELLAR_NETWORKS[network];

  useEffect(() => {
    session.current = { owner, network };
    return () => { session.current = null; };
  }, [network, owner]);

  useEffect(() => {
    let active = true;
    let loading = false;
    async function load(discover = false) {
      if (loading) return;
      loading = true;
      try {
        if (discover) {
          // RPC event history is finite. Configured, manually entered, and
          // order-derived expiries remain usable if the events are unavailable.
          const expiries = await discoverOptionsExpiries(server, deployment.contractId, network).catch(() => []);
          if (!active) return;
          for (const expiry of expiries) observedExpiries.current.add(expiry);
        }
        const snapshot = await readOptionsMarket(server, network, {
          ...deployment, expiries: [...observedExpiries.current],
        }, owner, depth);
        if (!active) return;
        for (const expiry of snapshot.expiries) observedExpiries.current.add(expiry);
        setMarket(snapshot);
        setLoadError("");
        void readOptionsReferencePrice(server, network, snapshot).catch(() => undefined).then(price => {
          if (active) setReferencePrice(price);
        });
      } catch (error) {
        if (active) setLoadError(errorMessage(error));
      } finally {
        loading = false;
      }
    }
    void load(true);
    const timer = window.setInterval(() => void load(), 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [server, deployment, network, owner, depth, refresh]);

  const expiryChoice = form.expiry || String(market?.expiries[0] ?? CUSTOM_EXPIRY);
  const expiry = expiryChoice === CUSTOM_EXPIRY ? parseOptionsExpiry(customExpiry) : Number(expiryChoice);
  const ownOrders = owner ? (market?.orders ?? []).filter(order => order.trader === owner) : [];
  const ownPositions = owner ? (market?.positions ?? []).filter(position => position.buyer === owner || position.seller === owner) : [];
  const book = market?.orders.filter(order => order.status === "Open" && order.expiry > market.now) ?? [];
  const trading = Boolean(market?.activePair && !market.paused && !loadError);
  let escrow: ReturnType<typeof optionEscrow> | undefined;
  try { escrow = optionEscrow(readTerms(form, expiry ?? 0)); } catch { /* Incomplete tickets have no escrow total. */ }

  function update<K extends keyof OrderForm>(key: K, value: OrderForm[K]) {
    setForm(previous => ({ ...previous, [key]: value }));
  }

  function applyOrderTerms(order: LedgerOrder) {
    setForm({
      side: order.side === "Buy" ? "Sell" : "Buy",
      kind: order.kind, expiry: String(order.expiry),
      amount: formatOptionsAmount(order.amount),
      strike: formatOptionsAmount(order.strike, 14),
      premium: formatOptionsAmount(order.premium),
    });
    setActivity(undefined);
    formTop.current?.focus();
  }

  async function transact(label: string, makeCalls: (account: string) => OptionsCall[] | Promise<OptionsCall[]>) {
    if (busy.current) return;
    if (!owner) {
      await wallet.connect();
      return;
    }
    busy.current = true;
    setPending(true);
    setActivity({ text: "Checking " + label + "…" });
    let hash: string | undefined;
    const assertSession = () => {
      if (session.current?.owner !== owner || session.current.network !== network) {
        throw new Error("The wallet or network changed. Review the action again.");
      }
    };
    try {
      const calls = await makeCalls(owner);
      for (const [index, call] of calls.entries()) {
        assertSession();
        setActivity({ text: "Preparing the Stellar transaction…", hash });
        const result = await submitOptionsCall(server, network, owner, call, wallet.signTransaction, submitted => {
          hash = submitted;
          setActivity({ text: "Waiting for Stellar confirmation…", hash });
        }, assertSession, fee => {
          const prompt = calls.length > 1 ? "Approve transaction " + (index + 1) + " of " + calls.length + " in your wallet."
            : "Approve in your wallet.";
          setActivity({ text: prompt + " Network fee up to " + amount(fee, "XLM") + ".", hash });
        });
        hash = result.hash;
      }
      setActivity({ text: label + " confirmed on " + name + ".", hash });
      void wallet.refreshBalances().catch(() => undefined);
    } catch (error) {
      setActivity({ text: errorMessage(error), hash, error: true });
    } finally {
      busy.current = false;
      setPending(false);
      setRefresh(value => value + 1);
    }
  }

  function submitOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void transact("Order", async account => {
      if (!market || !trading) throw new Error("Trading is unavailable for this pair.");
      if (!expiry || expiry <= market.now) throw new Error("Enter a future expiry in UTC, including seconds.");
      const terms = readTerms(form, expiry);
      const required = optionEscrow(terms);
      const issuer = STELLAR_NETWORKS[network].usdcIssuer;
      const available = wallet.getBalance(required.asset, required.asset === "USDC" ? issuer : undefined);
      if (available !== undefined && Number(formatOptionsAmount(required.amount)) > available) {
        throw new Error("There is not enough " + required.asset + " for this escrow.");
      }
      if (terms.side === "Sell" && terms.kind === "Call" && wallet.balanceStatus === "success"
        && wallet.getBalance("USDC", issuer) === undefined) {
        throw new Error("Add the USDC trustline in your wallet before selling a call so it can receive the premium.");
      }
      if (!await isOptionsExpiryEnabled(server, deployment, network, expiry)) {
        throw new Error("The contract has not enabled this expiry.");
      }
      observedExpiries.current.add(expiry);
      return [createOptionCall(deployment.contractId, network, account, terms)];
    });
  }

  return (
    <div className="live-options">
      <div className="options-page-header">
        <div className="options-title-block">
          <h1>Options</h1>
          <p>XLM / USDC · Stellar {name}</p>
        </div>
        <dl className="options-market-summary">
          <div><dt>Chainlink reference</dt><dd>{referencePrice === undefined ? "—" : formatOptionsAmount(referencePrice, 14) + " USDC"}</dd></div>
        </dl>
      </div>
      {loadError && <p role="alert" className="live-options-error">{loadError} <button type="button" className="trade-button trade-button--secondary" onClick={() => setRefresh(value => value + 1)}>Retry</button></p>}
      {!market && !loadError && <p role="status">Reading the Options contract…</p>}
      {market && !market.activePair && <p role="status">XLM / USDC is disabled on this Options contract.</p>}
      {market?.paused && <p role="status">New orders and matching are paused. Open orders can still be cancelled.</p>}
      <div className="live-options-grid">
        <section className="live-options-panel" aria-labelledby="live-options-book">
          <header><h2 id="live-options-book">Open orders</h2><button type="button" className="trade-button trade-button--secondary" onClick={() => setRefresh(value => value + 1)}>Refresh</button></header>
          {market && book.length === 0 && <p>No open orders in the loaded history.</p>}
          {book.length > 0 && <div className="live-options-table" tabIndex={0} role="region" aria-label="Open options orders">
            <table><thead><tr><th scope="col">Order</th><th scope="col">Expiry</th><th scope="col">Size</th><th scope="col">Strike</th><th scope="col">Premium</th><th scope="col">Action</th></tr></thead>
              <tbody>{book.map(order => {
                const counter = market?.canMatch ? book.find(candidate => compatibleOrders(order, candidate, market.now)
                  && market.expiries.includes(candidate.expiry)) : undefined;
                return <tr key={order.id}><th scope="row">#{order.id} {order.side} {order.kind}</th>
                  <td>{expiryLabel(order.expiry)}</td><td>{amount(order.amount, "XLM")}</td>
                  <td>{formatOptionsAmount(order.strike, 14)}</td><td>{amount(order.premium, "USDC")}</td>
                  <td><div className="live-options-actions">
                    {owner !== order.trader && <button type="button" className="trade-button trade-button--secondary" disabled={pending || !trading || !market?.expiries.includes(order.expiry)} onClick={() => applyOrderTerms(order)}>Use terms</button>}
                    {counter && <button type="button" className="trade-button trade-button--secondary" disabled={pending || !trading} onClick={() => void transact("Match", account => [matchOptionsCall(deployment.contractId, account, order.id, counter.id)])}>Match with #{counter.id}</button>}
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
              <label>Size (XLM)<input inputMode="decimal" value={form.amount} onChange={event => update("amount", event.target.value)} required /></label>
              <label>Strike (USDC / XLM)<input inputMode="decimal" value={form.strike} onChange={event => update("strike", event.target.value)} required /></label>
              <label className="is-wide">Total premium (USDC)<input inputMode="decimal" value={form.premium} onChange={event => update("premium", event.target.value)} required /></label>
            </div>
            {escrow && <p className="live-options-escrow">Escrow at submission <strong>{amount(escrow.amount, escrow.asset)}</strong></p>}
            {owner
              ? <button type="submit" className="trade-button trade-button--primary" disabled={!trading || pending}>Place order</button>
              : <button type="button" className="trade-button trade-button--primary" disabled={!wallet.isReady || wallet.isConnecting} onClick={() => void wallet.connect()}>Connect wallet</button>}
            <p className="live-options-hint">Your order opens a position when a keeper matches it with a compatible order.</p>
          </form>
        </section>
      </div>
      {activity && <p className={activity.error ? "live-options-error" : "live-options-activity"} role={activity.error ? "alert" : "status"}>
        {activity.text} {activity.hash && <a href={explorerBaseUrl + "/tx/" + activity.hash} target="_blank" rel="noreferrer">View transaction</a>}
      </p>}
      {owner && <section className="live-options-panel live-options-history" aria-labelledby="live-options-account">
        <header><h2 id="live-options-account">My options</h2></header>
        <div className="live-options-history-grid">
          <div><h3>Orders</h3>{ownOrders.length === 0 ? <p>No orders in the loaded history.</p> : <ul>{ownOrders.map(order =>
            <li key={order.id}><div><strong>#{order.id} {order.side} {order.kind}</strong><span>{order.status} · {amount(order.amount, "XLM")} · {expiryLabel(order.expiry)}</span></div>
              {order.status === "Open" && <button type="button" className="trade-button trade-button--secondary" disabled={pending} onClick={() => void transact("Cancellation", account => [cancelOptionCall(deployment.contractId, account, order.id)])}>Cancel #{order.id}</button>}</li>
          )}</ul>}</div>
          <div><h3>Positions</h3>{ownPositions.length === 0 ? <p>No positions in the loaded history.</p> : <ul>{ownPositions.map(position =>
            <li key={position.id}><div><strong>#{position.id} {position.buyer === owner ? "Long" : "Short"} {position.kind}</strong>
              <span>{position.status} · {amount(position.amount, "XLM")} · {expiryLabel(position.expiry)}</span>
              <span>Premium {amount(position.premium, "USDC")} · Strike {formatOptionsAmount(position.strike, 14)} USDC / XLM</span>
              {position.status === "Settled" && <>
                <span>Settlement price {formatOptionsAmount(position.settlementPrice, 14)} USDC / XLM</span>
                <span>Settlement payout {amount(position.buyer === owner ? position.buyerPayout : position.sellerPayout, position.kind === "Call" ? "XLM" : "USDC")}</span>
              </>}
            </div>{position.status === "Open" && market && position.expiry <= market.now &&
              <button type="button" className="trade-button trade-button--secondary" disabled={pending} onClick={() => void transact("Settlement", () => optionsSettlementCalls(server, network, deployment, market, position))}>Settle #{position.id}</button>}</li>
          )}</ul>}</div>
        </div>
      </section>}
    </div>
  );
}
