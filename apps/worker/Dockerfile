# Worker image (plan 7.6). Build from the REPO ROOT, because the worker needs packages/shared:
#   docker build -f apps/worker/Dockerfile -t fileforge-worker .
#   Fargate ARM64: docker build --platform linux/arm64 -f apps/worker/Dockerfile -t fileforge-worker .
#
# node:22-slim is Debian (glibc), so sharp's prebuilt binaries work. `npm ci` runs INSIDE the image,
# so it installs the sharp binary for the image's platform (amd64 or arm64), not for your PC.

# ---- build: install everything, compile shared + worker -------------------------------------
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
RUN npm ci --include-workspace-root -w @fileforge/shared -w @fileforge/worker

COPY packages/shared packages/shared
COPY apps/worker apps/worker
RUN npm run build -w @fileforge/shared && npm run build -w @fileforge/worker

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
RUN npm ci --omit=dev -w @fileforge/shared -w @fileforge/worker && npm cache clean --force

COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/apps/worker/dist apps/worker/dist

# Non-root: the node user exists in the official image.
USER node

# No port and no HEALTHCHECK: the worker only polls SQS. ECS restarts it if the process exits.
# node directly (not npm start): SIGTERM reaches the app, so graceful shutdown (7.5) works.
CMD ["node", "--enable-source-maps", "apps/worker/dist/index.js"]
