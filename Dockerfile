ARG NODE_VERSION=22-alpine

FROM node:${NODE_VERSION} AS base
WORKDIR /app

# Stage 1: install dependencies exactly as pinned in the lockfile.
FROM base AS deps
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

# Stage 2: build the standalone Next.js bundle.
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# NEXT_PUBLIC_* values are inlined into the bundle by `next build`, so they are
# build arguments rather than runtime environment. Changing them needs a rebuild.
ARG NEXT_PUBLIC_BLUX_APP_ID
ARG NEXT_PUBLIC_PERPETUALS_PAYMENT_DESTINATION
ARG NEXT_PUBLIC_OPTIONS_TESTNET_CONTRACT_ID
ARG NEXT_PUBLIC_OPTIONS_MAINNET_CONTRACT_ID
ARG NEXT_PUBLIC_OPTIONS_TESTNET_EXPIRIES
ARG NEXT_PUBLIC_OPTIONS_MAINNET_EXPIRIES

ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# Stage 3: minimal runtime with only the traced server files and static assets.
FROM base AS runner
ARG PORT=3002
ENV NODE_ENV=production \
    PORT=${PORT} \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 --ingroup nodejs nextjs \
 && mkdir .next \
 && chown nextjs:nodejs .next

COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs

EXPOSE ${PORT}

CMD ["node", "server.js"]
