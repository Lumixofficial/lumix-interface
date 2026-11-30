import { circleTestnetUsdc } from "./spot-verified-assets.json";

export const STELLAR_NETWORKS = {
  mainnet: {
    id: "mainnet", label: "Stellar Mainnet", name: "Mainnet",
    passphrase: "Public Global Stellar Network ; September 2015",
    horizonUrl: "https://horizon.stellar.org",
    sorobanRpcUrl: "https://mainnet.sorobanrpc.com",
    explorerBaseUrl: "https://stellar.expert/explorer/public",
    usdcIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  },
  testnet: {
    id: "testnet", label: "Stellar Testnet", name: "Testnet",
    passphrase: "Test SDF Network ; September 2015",
    horizonUrl: "https://horizon-testnet.stellar.org",
    sorobanRpcUrl: "https://soroban-testnet.stellar.org",
    explorerBaseUrl: "https://stellar.expert/explorer/testnet",
    usdcIssuer: circleTestnetUsdc.issuer,
  },
} as const;

export type StellarNetworkId = keyof typeof STELLAR_NETWORKS;

export function walletAssetKey(assetCode: string, assetIssuer?: string) {
  const normalizedCode = assetCode.toUpperCase();
  return assetIssuer
    ? `${normalizedCode}:${assetIssuer.toUpperCase()}`
    : normalizedCode;
}
