import { StrKey } from "@stellar/stellar-sdk/base";
import { STELLAR_NETWORKS, type StellarNetworkId } from "./stellar-network";

// Local checksum validation only. No account lookups or ledger requests.
export function earnAccountUrl(account: string | null | undefined, network: StellarNetworkId = "testnet") {
  if (!account || !StrKey.isValidEd25519PublicKey(account)) return undefined;
  return `${STELLAR_NETWORKS[network].explorerBaseUrl}/account/${encodeURIComponent(account)}`;
}
