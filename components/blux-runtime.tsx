"use client";

import { usePathname } from "next/navigation";
import {
  BluxEvent,
  BluxProvider,
  events,
  getState,
  networks,
  StellarSdk,
  useBalances,
  useBlux,
  useNetwork,
  useSwitchNetwork,
} from "@bluxcc/react";
import { getNetwork as getFreighterNetwork } from "@stellar/freighter-api";
import { useQuery } from "@tanstack/react-query";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { WalletContext, type BalanceStatus, type WalletContextValue, type WalletSubmittedTransaction } from "./wallet-provider";
import { LUMIX_PUBLIC_CONFIG } from "./runtime-config";
import { STELLAR_NETWORKS, walletAssetKey, type StellarNetworkId } from "./stellar-network";
import { clearSavedWallet, saveWallet } from "./wallet-session";

type LumixTheme = "dark" | "light";
type WalletBalanceLine = {
  asset_type: string;
  balance: string;
  asset_code?: string;
  asset_issuer?: string;
  selling_liabilities?: string;
};

// Horizon includes open-offer commitments as selling liabilities. Subtract
// those once to expose the amount the account can actually spend.
function spendableBalance(line: WalletBalanceLine) {
  const balance = Number(line.balance);
  const sellingLiabilities = Number(line.selling_liabilities ?? 0);
  if (!Number.isFinite(balance) || !Number.isFinite(sellingLiabilities)) return undefined;
  return Math.max(0, balance - sellingLiabilities);
}

function walletBalanceError(error: unknown, label: string) {
  if (!error) return "";
  const status = typeof error === "object" && "response" in error
    ? (error.response as { status?: unknown } | undefined)?.status
    : undefined;
  if (status === 404) return `This wallet address is not funded on ${label} yet.`;
  const message = error instanceof Error ? error.message : String(error);
  return message ? `The wallet balance could not be loaded on ${label}: ${message}` : `The wallet balance could not be loaded on ${label}.`;
}

async function readOptionsWalletNetwork(state: ReturnType<typeof getState>) {
  const user = state.user;
  // Blux can fill the restored session's walletPassphrase from the app network.
  // Its public store exposes wallet names, so read Freighter through its API.
  if (!state.authState.isAuthenticated || user?.authMethod !== "wallet" || user.authValue.trim().toLowerCase() !== "freighter") return null;
  const reported = await getFreighterNetwork().catch(() => undefined);
  if (!reported || reported.error) return null;
  const passphrase = reported.networkPassphrase?.trim();
  if (passphrase && Object.values<string>(StellarSdk.Networks).includes(passphrase)) return passphrase;
  const networkName = (reported.network || passphrase)?.trim().toLowerCase().replace(/\s/g, "");
  switch (networkName) {
    case "testnet":
    case "stellartestnet": return networks.testnet;
    case "public":
    case "mainnet":
    case "stellarmainnet": return networks.mainnet;
    case "futurenet": return StellarSdk.Networks.FUTURENET;
    case "custom":
    case "customnetwork": return passphrase || null;
    default: return null;
  }
}

const darkAppearance = {
  logo: "https://i.ibb.co/Kj8Rmyf7/lumix-logo-type-white.png",
  fontFamily: "var(--lumix-inter), Inter, sans-serif",
  textColor: "#f4f4f5",
  accentColor: "#2e5cff",
  background: "#0a0a0b",
  fieldBackground: "#141416",
  borderColor: "#2a2a2d",
  borderWidth: "1px",
  borderRadius: "28px",
  outlineColor: "#2a2a2d",
  outlineWidth: "2px",
  outlineRadius: "20px",
  backdropBlur: "8px",
  backdropColor: "rgba(0, 0, 0, 0.60)",
  boxShadow: "0 24px 64px rgba(0, 0, 0, 0.50)",
} as const;

const lightAppearance = {
  logo: "https://i.ibb.co/8gTSX5md/lumix-logo-type-black.png",
  fontFamily: "var(--lumix-inter), Inter, sans-serif",
  textColor: "#17171a",
  accentColor: "#244de0",
  background: "#fafafd",
  fieldBackground: "#eeeef2",
  borderColor: "#d8d8e0",
  borderWidth: "1px",
  borderRadius: "28px",
  outlineColor: "#d8d8e0",
  outlineWidth: "2px",
  outlineRadius: "20px",
  backdropBlur: "8px",
  backdropColor: "rgba(0, 0, 0, 0.52)",
  boxShadow: "0 24px 64px rgba(23, 23, 26, 0.18)",
} as const;

function useLumixTheme() {
  const [theme, setTheme] = useState<LumixTheme>("dark");

  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => setTheme(root.dataset.theme === "light" ? "light" : "dark");
    syncTheme();

    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  return theme;
}

function WalletController({ children }: { children: ReactNode }) {
  const isOptions = usePathname() === "/options";
  const blux = useBlux();
  const passphrase = useNetwork();
  const network = STELLAR_NETWORKS[passphrase === networks.testnet ? "testnet" : "mainnet"];
  const { switchNetwork } = useSwitchNetwork();
  const changeNetwork = useCallback((id: StellarNetworkId) => switchNetwork(networks[id]), [switchNetwork]);
  const providerReady = blux.isReady === true;
  const restoredAddress = blux.user?.address || undefined;
  const isAuthenticated = providerReady && blux.isAuthenticated && Boolean(restoredAddress);
  const address = isAuthenticated ? restoredAddress : undefined;
  const checkOptionsNetwork = isOptions && network.id === "testnet" && isAuthenticated;
  const optionsWalletNetwork = useQuery({
    queryKey: ["lumix", "options-wallet-network", address, blux.user?.authValue],
    queryFn: () => readOptionsWalletNetwork(getState()),
    enabled: checkOptionsNetwork,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: "always",
  });
  const refetchOptionsWalletNetwork = optionsWalletNetwork.refetch;
  const refreshOptionsWalletNetwork = useCallback(async () => {
    if (!checkOptionsNetwork) return null;
    const result = await refetchOptionsWalletNetwork({ cancelRefetch: false });
    return result.isSuccess ? result.data : null;
  }, [checkOptionsNetwork, refetchOptionsWalletNetwork]);
  const walletNetwork = checkOptionsNetwork
    ? optionsWalletNetwork.isSuccess ? optionsWalletNetwork.data ?? undefined : undefined
    : isAuthenticated ? blux.user?.walletPassphrase : undefined;
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectionMessage, setConnectionMessage] = useState("");
  useEffect(() => {
    if (!checkOptionsNetwork) return;
    const refresh = () => void refreshOptionsWalletNetwork();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [checkOptionsNetwork, refreshOptionsWalletNetwork]);

  useEffect(() => {
    // Blux otherwise follows an extension wallet's network after login.
    if (providerReady) changeNetwork("mainnet");
  }, [changeNetwork, providerReady]);

  const balancesQuery = useBalances(
    {
      address,
      includeZeroBalances: true,
      network: network.passphrase,
    },
    {
      enabled: isAuthenticated,
      gcTime: 0,
      refetchOnMount: isOptions ? true : "always",
      refetchOnReconnect: isOptions ? true : "always",
      refetchOnWindowFocus: isOptions ? true : "always",
      refetchInterval: isOptions ? 30_000 : 10_000,
      refetchIntervalInBackground: false,
      retry: 1,
      staleTime: isOptions ? 10_000 : 0,
    },
  );
  const refetchBalances = balancesQuery.refetch;
  // BluxProvider owns session hydration. Only persist its verified user;
  // an initially unauthenticated snapshot is not a failed restore or logout.
  useEffect(() => {
    if (!isAuthenticated || !address) return;
    saveWallet(address);
  }, [address, isAuthenticated]);

  useEffect(() => {
    // Authentication arrives asynchronously from the shared wallet store.
    if (isAuthenticated) queueMicrotask(() => setConnectionMessage(""));
  }, [address, isAuthenticated]);

  useEffect(() => {
    // Blux's modal-based login promise intentionally remains pending until a
    // user authenticates. The modal lifecycle, rather than that promise, owns
    // Lumix's short-lived button state so cancellation never leaves it stuck.
    const releaseConnectingState = () => setIsConnecting(false);
    const stopOpenedListener = events.on(BluxEvent.ModalOpened, releaseConnectingState);
    const stopClosedListener = events.on(BluxEvent.ModalClosed, releaseConnectingState);
    const stopLogoutListener = events.on(BluxEvent.LoggedOut, () => { clearSavedWallet(); releaseConnectingState(); });
    return () => {
      stopOpenedListener();
      stopClosedListener();
      stopLogoutListener();
    };
  }, []);

  const { assetBalances, balances } = useMemo<{
    assetBalances: Record<string, number>;
    balances: Record<string, number>;
  }>(() => {
    if (!isAuthenticated || !balancesQuery.data) return { assetBalances: {}, balances: {} };

    return (balancesQuery.data as WalletBalanceLine[]).reduce<{
      assetBalances: Record<string, number>;
      balances: Record<string, number>;
    }>((result, balance) => {
      const code = balance.asset_type === "native" ? "XLM" : balance.asset_code?.toUpperCase();
      if (!code) return result;

      const spendable = spendableBalance(balance);
      if (spendable === undefined) return result;
      const issuer = balance.asset_type === "native" ? undefined : balance.asset_issuer;
      result.assetBalances[walletAssetKey(code, issuer)] = spendable;

      // Only the canonical USDC trustline for this network can populate the
      // shared symbol balance. A same-symbol asset from another issuer cannot
      // be mistaken for spendable Lumix collateral.
      if (code !== "USDC" || issuer === network.usdcIssuer) {
        result.balances[code] = spendable;
      }
      return result;
    }, { assetBalances: {}, balances: {} });
  }, [balancesQuery.data, isAuthenticated, network]);

  const balanceStatus: BalanceStatus = !isAuthenticated
    ? "idle"
    : balancesQuery.isPending
      ? "loading"
      : balancesQuery.isError
        ? "error"
        : "success";
  const balanceError = balanceStatus === "error" ? walletBalanceError(balancesQuery.error, network.label) : "";

  const connect = useCallback(async () => {
    if (!blux.isReady || blux.isAuthenticated || isConnecting) return;
    setConnectionMessage("");
    setIsConnecting(true);
    void blux.login()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message.toLowerCase() : "";
        const wasDismissed = ["cancel", "close", "dismiss", "abort", "reject"].some((term) => message.includes(term));
        setConnectionMessage(wasDismissed
          ? "Wallet connection cancelled."
          : "Wallet connection failed. Please try again.");
      })
      .finally(() => setIsConnecting(false));
  }, [blux, isConnecting]);

  const disconnect = useCallback(() => {
    clearSavedWallet();
    setConnectionMessage("");
    setIsConnecting(false);
    blux.logout();
  }, [blux]);

  const openProfile = useCallback(() => {
    if (!isAuthenticated) return;
    blux.profile();
  }, [blux, isAuthenticated]);

  const refreshBalances = useCallback(async () => {
    if (!isAuthenticated) return;
    await refetchBalances();
  }, [isAuthenticated, refetchBalances]);

  const signTransaction = useCallback(async (xdr: string, id: StellarNetworkId) => {
    const state = getState();
    if (!state.authState.isAuthenticated || state.user?.address !== address) {
      throw new Error("The connected account changed. Review the transaction again.");
    }
    const passphrase = networks[id];
    if (state.stellar?.activeNetwork !== passphrase) {
      throw new Error(`Switch to ${STELLAR_NETWORKS[id].label} before approving this transaction.`);
    }
    if (isOptions && id === "testnet") {
      const confirmed = await refreshOptionsWalletNetwork();
      const current = getState();
      if (!current.authState.isAuthenticated || current.user !== state.user || current.stellar?.activeNetwork !== passphrase) {
        throw new Error("The wallet or network changed. Review the action again.");
      }
      if (confirmed && confirmed !== passphrase) throw new Error("Switch your wallet to Stellar Testnet.");
    } else if (state.user?.authMethod === "wallet" && state.user.walletPassphrase !== passphrase) {
      throw new Error(`Switch the wallet to ${STELLAR_NETWORKS[id].label} before approving this transaction.`);
    }
    const signed = await blux.signTransaction(xdr, { network: passphrase });
    if (typeof signed !== "string" || !signed) throw new Error("The wallet returned no signed transaction.");
    return signed;
  }, [address, blux, isOptions, refreshOptionsWalletNetwork]);

  const sendTransaction = useCallback(async (xdr: string, id: StellarNetworkId): Promise<WalletSubmittedTransaction> => {
    if (!isAuthenticated) throw new Error("Wallet is not connected.");
    const network = networks[id];
    if (getState().stellar?.activeNetwork !== network) {
      throw new Error(`Switch to ${STELLAR_NETWORKS[id].label} before approving this transaction.`);
    }
    const result = await blux.sendTransaction(xdr, { network });
    if (!result || typeof result !== "object" || !("hash" in result) || typeof result.hash !== "string") {
      throw new Error("The wallet did not return a submitted transaction hash.");
    }
    return { hash: result.hash };
  }, [blux, isAuthenticated]);

  const clearConnectionMessage = useCallback(() => setConnectionMessage(""), []);
  const getBalance = useCallback((assetCode: string, assetIssuer?: string) => {
    if (!isAuthenticated || balanceStatus !== "success") return undefined;
    if (assetIssuer) return assetBalances[walletAssetKey(assetCode, assetIssuer)];
    return balances[assetCode.toUpperCase()];
  }, [assetBalances, balanceStatus, balances, isAuthenticated]);

  const walletState = useMemo<WalletContextValue>(() => ({
    address,
    balanceError,
    balances,
    balanceStatus,
    connectionMessage,
    isAuthenticated,
    isConnecting,
    isReady: providerReady,
    network: network.id,
    walletNetwork,
    changeNetwork,
    clearConnectionMessage,
    connect,
    disconnect,
    getBalance,
    openProfile,
    refreshBalances,
    refreshOptionsWalletNetwork,
    signTransaction,
    sendTransaction,
  }), [address, balanceError, balanceStatus, balances, changeNetwork, clearConnectionMessage, connect, connectionMessage, disconnect, getBalance, isAuthenticated, isConnecting, network.id, openProfile, providerReady, refreshBalances, refreshOptionsWalletNetwork, sendTransaction, signTransaction, walletNetwork]);

  return <WalletContext.Provider value={walletState}>
    {connectionMessage && (
      <div className="wallet-connection-message" role="status" aria-live="polite">
        <span>{connectionMessage}</span>
        <button type="button" onClick={clearConnectionMessage} aria-label="Dismiss wallet connection message">Dismiss</button>
      </div>
    )}
    {children}
  </WalletContext.Provider>;
}

export function BluxRuntime({ children }: { children: ReactNode }) {
  const theme = useLumixTheme();
  const config = useMemo<ComponentProps<typeof BluxProvider>["config"]>(() => ({
    appName: "Lumix",
    appId: LUMIX_PUBLIC_CONFIG.bluxAppId,
    networks: [networks.mainnet, networks.testnet],
    defaultNetwork: networks.mainnet,
    transports: {
      [networks.mainnet]: {
        horizon: STELLAR_NETWORKS.mainnet.horizonUrl,
        soroban: STELLAR_NETWORKS.mainnet.sorobanRpcUrl,
      },
      [networks.testnet]: {
        horizon: STELLAR_NETWORKS.testnet.horizonUrl,
        soroban: STELLAR_NETWORKS.testnet.sorobanRpcUrl,
      },
    },
    explorer: "stellarexpert",
    promptOnWrongNetwork: true,
    showWalletUIs: false,
    // In 0.3.10 this flag makes the modal sticky, not the session persistent.
    // createConfig automatically validates and restores Blux's saved session.
    isPersistent: false,
    loginMethods: ["wallet", "email", "google"],
    appearance: theme === "light" ? lightAppearance : darkAppearance,
  }), [theme]);

  return (
    <BluxProvider config={config}>
      <WalletController>{children}</WalletController>
    </BluxProvider>
  );
}
