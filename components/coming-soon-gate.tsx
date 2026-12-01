"use client";

import type { ReactNode } from "react";
import { FEATURES, isFeatureAvailable, type FeatureId } from "./app-routes";
import { STELLAR_NETWORKS } from "./stellar-network";
import { useWallet } from "./wallet-provider";

export function ComingSoonGate({ feature, children }: { feature: FeatureId; children: ReactNode }) {
  const { network, changeNetwork, isReady } = useWallet();
  if (isFeatureAvailable(feature, network)) return children;

  const { label } = FEATURES[feature];
  const otherNetwork = network === "testnet" ? "mainnet" : "testnet";
  const canSwitch = feature === "options" && isFeatureAvailable(feature, otherNetwork);
  const contextId = `coming-soon-${feature}-context`;
  const titleId = `coming-soon-${feature}-title`;

  return (
    <div className="coming-soon-gate">
      <div className="coming-soon-preview" inert aria-hidden="true">
        {children}
      </div>
      <div className="coming-soon-overlay">
        <section className="coming-soon-card" aria-labelledby={`${contextId} ${titleId}`}>
          <p className="coming-soon-context" id={contextId}>{label}</p>
          <h1 id={titleId}>Coming soon</h1>
          <p className="coming-soon-description">{canSwitch ? "Options trading is available on " + STELLAR_NETWORKS[otherNetwork].label + "." : "We’re working on this. Check back soon."}</p>
          {canSwitch && <button type="button" className="trade-button trade-button--primary" disabled={!isReady} onClick={() => changeNetwork(otherNetwork)}>Switch to {STELLAR_NETWORKS[otherNetwork].name}</button>}
        </section>
      </div>
    </div>
  );
}
