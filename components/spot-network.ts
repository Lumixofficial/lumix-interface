import { STELLAR_NETWORKS, type StellarNetworkId } from "./stellar-network";

export type SpotNetworkId = StellarNetworkId;
export const SPOT_NETWORK_ID = "mainnet" satisfies SpotNetworkId;
export const SPOT_MAINNET_USDC_ISSUER = STELLAR_NETWORKS.mainnet.usdcIssuer;
export const SPOT_MAINNET_EURC_ISSUER = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";

export const spotNetwork = (id: SpotNetworkId = SPOT_NETWORK_ID) => STELLAR_NETWORKS[id];
