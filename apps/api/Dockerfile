# API image (plan 5.10). Build from the REPO ROOT, because the API needs packages/shared:
#   docker build -f apps/api/Dockerfile -t fileforge-api .
#   (for Fargate ARM64: add --platform linux/arm64)

# ---- build: install everything, compile shared + api ----------------------------------------
FROM node:22-slim AS build
WORKDIR /app

# Manifests first, so `npm ci` is cached until a package.json or the lock file changes.
# Every workspace's package.json is copied so the lock file matches the workspace list.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/lambda-validate/package.json apps/lambda-validate/
COPY apps/web/package.json apps/web/
COPY infra/cdk/package.json infra/cdk/
RUN npm ci --include-workspace-root -w @fileforge/shared -w @fileforge/api

COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run build -w @fileforge/shared && npm run build -w @fileforge/api

# ---- runtime: production dependencies + compiled JavaScript only ------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/apps/api/package.json apps/api/
COPY --from=build /app/apps/worker/package.json apps/worker/
COPY --from=build /app/apps/lambda-validate/package.json apps/lambda-validate/
COPY --from=build /app/apps/web/package.json apps/web/
COPY --from=build /app/infra/cdk/package.json infra/cdk/
RUN npm ci --omit=dev -w @fileforge/shared -w @fileforge/api && npm cache clean --force

COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/apps/api/dist apps/api/dist

# Non-root: the node user exists in the official image.
USER node
EXPOSE 3000

# Same check the ALB does. Node 22 has fetch built in, so no curl is needed in the image.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

# node directly (not npm start): SIGTERM reaches the app, so graceful shutdown (5.9) works.
CMD ["node", "--enable-source-maps", "apps/api/dist/server.js"]
