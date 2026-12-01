import type { StellarNetworkId } from "./stellar-network";

export function optionsDeployment(network: StellarNetworkId) {
  const contractId = (network === "testnet"
    ? process.env.NEXT_PUBLIC_OPTIONS_TESTNET_CONTRACT_ID
    : process.env.NEXT_PUBLIC_OPTIONS_MAINNET_CONTRACT_ID)?.trim();
  if (!contractId || !/^C[A-Z2-7]{55}$/.test(contractId)) return undefined;
  const expiryList = network === "testnet"
    ? process.env.NEXT_PUBLIC_OPTIONS_TESTNET_EXPIRIES
    : process.env.NEXT_PUBLIC_OPTIONS_MAINNET_EXPIRIES;
  const expiries = [...new Set((expiryList ?? "").split(",").map(value => value.trim())
    .filter(value => /^[1-9][0-9]{0,11}$/.test(value)).map(Number))].sort((a, b) => a - b);
  return { contractId, expiries };
}

export const LUMIX_PUBLIC_CONFIG = {
  get bluxAppId() {
    const appId = process.env.NEXT_PUBLIC_BLUX_APP_ID?.trim();
    if (!appId) {
      throw new Error("[Lumix configuration] Missing required environment variable: NEXT_PUBLIC_BLUX_APP_ID.");
    }
    return appId;
  },
  perpetualsPaymentDestination: process.env.NEXT_PUBLIC_PERPETUALS_PAYMENT_DESTINATION?.trim().toUpperCase(),
} as const;
