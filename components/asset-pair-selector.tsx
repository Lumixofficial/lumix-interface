"use client";

import { AssetDropdown } from "./asset-dropdown";
import { SpotTokenIcon } from "./spot-token-icon";
import { spotAsset, type SpotAsset } from "./spot-utils";
import type { StellarNetworkId } from "./stellar-network";

export type AssetPairId = "XLM-USDC" | "BTC-USDC" | "ETH-USDC";

export type AssetPairOption = {
  id: AssetPairId;
  base: "XLM" | "BTC" | "ETH";
  quote: "USDC";
  name: string;
  mark: string;
};

export const assetPairOptions: readonly AssetPairOption[] = [
  { id: "XLM-USDC", base: "XLM", quote: "USDC", name: "Stellar Lumens", mark: "X" },
  { id: "BTC-USDC", base: "BTC", quote: "USDC", name: "Bitcoin", mark: "B" },
  { id: "ETH-USDC", base: "ETH", quote: "USDC", name: "Ethereum", mark: "E" },
] as const;

type PairOption<Value extends string> = {
  id: Value;
  base: string;
  quote: string;
  name: string;
  mark: string;
  asset?: SpotAsset;
};
type PairSelectorProps<Value extends string> = {
  label: string;
  value: Value;
  onChange: (value: Value) => void;
  variant?: "default" | "segmented";
  pairs: readonly PairOption<Value>[];
  disabled?: boolean;
  network?: StellarNetworkId;
};

export function AssetPairSelector({ pairs = assetPairOptions, ...props }: Omit<PairSelectorProps<AssetPairId>, "pairs"> & {
  pairs?: readonly AssetPairOption[];
}) {
  return <OptionsAssetPairSelector {...props} pairs={pairs} />;
}

export function OptionsAssetPairSelector<Value extends string>({
  label, value, onChange, variant = "default", pairs, disabled, network,
}: PairSelectorProps<Value>) {
  const selectedPair = pairs.find((pair) => pair.id === value);
  const native = network && spotAsset("XLM", undefined, network);
  const icon = (pair: PairOption<Value>) => pair.asset ?? (pair.base === "XLM" ? native : undefined);
  const selectedAsset = selectedPair && icon(selectedPair);
  return <AssetDropdown label={label} value={value} onChange={onChange} disabled={disabled || !pairs.length}
    matchTriggerWidth={variant === "segmented"}
    className={`options-pair-trigger${variant === "segmented" ? " options-pair-trigger--segmented" : ""}`}
    menuClassName={`options-pair-menu${variant === "segmented" ? " options-pair-menu--segmented" : ""}`}
    selectedContent={<span className="options-pair-label">{selectedAsset && <SpotTokenIcon asset={selectedAsset} />}
      {selectedPair ? `${selectedPair.base} / ${selectedPair.quote}` : "Select a market"}</span>}
    options={pairs.map((pair) => {
      const asset = icon(pair);
      return {
        value: pair.id,
        label: `${pair.base} / ${pair.quote}`,
        content: <>{asset ? <SpotTokenIcon asset={asset} />
          : <span className="asset-symbol" data-asset={pair.base}>{pair.mark}</span>}
          <span className="asset-select-option-copy"><strong>{pair.base} / {pair.quote}</strong><span>{pair.name}</span></span></>,
      };
    })} />;
}
