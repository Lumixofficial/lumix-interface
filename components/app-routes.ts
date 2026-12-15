import type { StellarNetworkId } from "./stellar-network";
import { optionsDeployment } from "./runtime-config";

export const APP_ROUTES = {
  home: "/spot",
  spot: "/spot",
  options: "/options",
  perpetuals: "/perpetuals",
  earnVaults: "/earn",
  portfolio: "/portfolio",
} as const;

export const FEATURES = {
  spot: { label: "Spot", route: APP_ROUTES.spot, comingSoon: false },
  options: { label: "Options", route: APP_ROUTES.options, comingSoon: false },
  perpetuals: { label: "Perpetuals", route: APP_ROUTES.perpetuals, comingSoon: false },
  earnVaults: { label: "Earn", route: APP_ROUTES.earnVaults, comingSoon: false },
  portfolio: { label: "Portfolio", route: APP_ROUTES.portfolio, comingSoon: false },
} as const;

export type FeatureId = keyof typeof FEATURES;
export type ProductNavigationLabel = (typeof FEATURES)[FeatureId]["label"];

export const PRODUCT_NAVIGATION = Object.values(FEATURES);

export const LAST_AVAILABLE_ROUTE_STORAGE_KEY = "lumix:last-available-route";

export function isFeatureAvailable(feature: FeatureId, network: StellarNetworkId) {
  return !FEATURES[feature].comingSoon || (feature === "options" && Boolean(optionsDeployment(network)));
}

export function isAvailableProductRoute(pathname: string, network: StellarNetworkId = "mainnet") {
  return (Object.keys(FEATURES) as FeatureId[]).some(
    (feature) => FEATURES[feature].route === pathname && isFeatureAvailable(feature, network),
  );
}

export function resolveAvailableReturnRoute(candidate: string | null | undefined, network: StellarNetworkId = "mainnet") {
  return candidate && isAvailableProductRoute(candidate, network) ? candidate : APP_ROUTES.home;
}
