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
