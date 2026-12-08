# syntax=docker/dockerfile:1

# ---- build: bundle the server and CLI into two self-contained files
FROM node:24-alpine AS build
WORKDIR /app
RUN npm install --global pnpm@12
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/plugin/package.json packages/plugin/
RUN pnpm install --frozen-lockfile
COPY packages/shared packages/shared
COPY packages/server packages/server
RUN pnpm --filter @vault-sync/server build

# ---- runtime: Node and the two bundles, nothing else
FROM node:24-alpine
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/packages/server/dist/index.cjs /app/packages/server/dist/cli.cjs ./
# `docker compose exec server vault-sync user add alice`
RUN printf '#!/bin/sh\nexec node /app/cli.cjs "$@"\n' > /usr/local/bin/vault-sync \
    && chmod +x /usr/local/bin/vault-sync \
    && mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "index.cjs"]
