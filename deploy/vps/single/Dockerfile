# Build from the repository root. Native bundling even for cross-platform builds.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm fetch --ignore-scripts
COPY packages ./packages
COPY apps ./apps
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --offline --frozen-lockfile --ignore-scripts
RUN node packages/cli/bin/mosetta.mjs build --root apps/platform --out /opt/mosetta-seed/platform --no-typecheck --no-released --no-showcase \
 && node packages/cli/bin/mosetta.mjs build --root apps/cabinet --out /opt/mosetta-seed/cabinet --no-typecheck --released /opt/mosetta-seed/platform/public/index.json --no-showcase \
 && node packages/cli/bin/mosetta.mjs build --root apps/api --out /opt/mosetta-seed/api --no-typecheck --released /opt/mosetta-seed/platform/public/index.json --no-showcase
RUN node packages/vps/scripts/bundle.mjs \
 && node -p "require('./node_modules/@mosetta/ui-kit-react/package.json').dependencies['@mosetta/react']" > /opt/mosetta-seed/author-sdk
COPY deploy/vps ./deploy/vps
RUN packages/vps/node_modules/.bin/esbuild deploy/vps/single/supervisor.mjs --platform=node --bundle --format=esm --minify \
  --banner:js='import {createRequire} from "node:module";const require=createRequire(import.meta.url);' \
  --external:../init/entrypoint.mjs --external:../public-egress.mjs --outfile=/app/deploy/vps/single/run.mjs \
 && packages/vps/node_modules/.bin/esbuild deploy/vps/seed-release.mjs --bundle --platform=node --format=esm --outfile=/opt/seed-release.mjs

FROM ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67 AS sql
FROM caddy:2-alpine AS web
FROM node:24-slim AS node
FROM public.ecr.aws/supabase/edge-runtime:v1.79.5
WORKDIR /app
COPY --from=sql /bin/sqld /usr/local/bin/
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=web /usr/bin/caddy /usr/local/bin/
COPY --from=build /app/packages/vps/dist/main ./main
COPY --from=build /opt/mosetta-seed /opt/mosetta-seed
COPY apps/cabinet/pages /opt/mosetta-seed/cabinet-app/pages
COPY packages/tenancy/migrations ./migrations
COPY deploy/vps/seed.mjs deploy/vps/seed-mutable-objects.mjs deploy/vps/garage-reader.mjs deploy/vps/template-theme.json deploy/vps/public-egress.mjs ./deploy/vps/
COPY deploy/vps/init/entrypoint.mjs ./deploy/vps/init/
COPY packages/vps/src/garagePublicReader.mjs packages/vps/src/mutableObjectKeys.mjs ./packages/vps/src/
COPY packages/sqlite-http/src/mutableObjects.mjs ./packages/sqlite-http/src/
COPY --from=build /opt/seed-release.mjs ./deploy/vps/seed-release.mjs
COPY --from=build /app/deploy/vps/single/run.mjs ./deploy/vps/single/
COPY deploy/vps/single/Caddyfile deploy/vps/single/cli.mjs ./
COPY --chmod=755 deploy/vps/single/mosetta-vps /usr/local/bin/
EXPOSE 80 443
ENTRYPOINT ["node", "/app/deploy/vps/single/run.mjs"]
