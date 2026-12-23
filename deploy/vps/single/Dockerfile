# syntax=docker/dockerfile:1
# Build from the repository root. Native compiles require a builder for the target CPU.
# For a trusted local build, pass --build-context workerd-native=/path/to/directory containing amd64/ or arm64/.
FROM node:24-slim AS native-build
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git patch pkg-config python3 unzip xz-utils zip \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY packages/isolate ./packages/isolate
ARG JOBS=4
RUN mkdir /build \
 && TMPDIR=/build OUTPUT_DIR=/out JOBS="$JOBS" bash packages/isolate/native/build.sh fastbuild \
 && rm -rf /build

FROM scratch AS workerd-native
ARG TARGETARCH
COPY --from=native-build /out/ /$TARGETARCH/

# JS bundling always runs on the build host.
FROM --platform=$BUILDPLATFORM node:24-slim AS dependencies
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm fetch --ignore-scripts
COPY packages ./packages
COPY apps ./apps
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --offline --frozen-lockfile --ignore-scripts

FROM dependencies AS host-build
COPY deploy/vps/single/workerd-entry.mjs deploy/vps/single/host-profile.mjs deploy/vps/single/embedded-sql.mjs deploy/vps/single/worker-command.mjs \
  deploy/vps/single/telemetry.mjs deploy/vps/single/request-window.mjs deploy/vps/single/cluster-storage.mjs deploy/vps/single/import-objects.mjs ./deploy/vps/single/
RUN packages/vps/node_modules/.bin/esbuild deploy/vps/single/workerd-entry.mjs --platform=node --bundle --format=esm --minify \
  --banner:js='import {createRequire} from "node:module";const require=createRequire(import.meta.url);' \
  --external:@mosetta/node-host --outfile=/opt/workerd-entry.mjs \
 && packages/vps/node_modules/.bin/esbuild deploy/vps/single/import-objects.mjs --platform=node --bundle --format=esm --outfile=/opt/import-objects.mjs

FROM dependencies AS build
COPY deploy/vps/build-seeds.mjs ./deploy/vps/
RUN node deploy/vps/build-seeds.mjs /opt/mosetta-seed \
 && node -p "require('./node_modules/@mosetta/ui-kit-react/package.json').dependencies['@mosetta/react']" > /opt/mosetta-seed/author-sdk
COPY deploy/vps ./deploy/vps
RUN packages/vps/node_modules/.bin/esbuild deploy/vps/single/supervisor.mjs --platform=node --bundle --format=esm --minify \
  --banner:js='import {createRequire} from "node:module";const require=createRequire(import.meta.url);' \
  --external:../init/entrypoint.mjs --outfile=/app/deploy/vps/single/run.mjs \
 && packages/vps/node_modules/.bin/esbuild deploy/vps/seed-release.mjs --bundle --platform=node --format=esm --outfile=/opt/seed-release.mjs

FROM caddy:2-alpine AS web
FROM node:24-slim AS runtime
WORKDIR /app
# workerd and Caddy use the system trust store. Keep cross-platform packaging
# free of target-architecture RUN steps when using prebuilt executables.
COPY --from=web /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ARG TARGETARCH
COPY --from=workerd-native --chmod=755 /$TARGETARCH/workerd /$TARGETARCH/workerd.guard /opt/mosetta/
COPY --from=workerd-native /$TARGETARCH/workerd.sha256 /opt/mosetta/
COPY packages/isolate/package.json ./node_modules/@mosetta/isolate/
COPY packages/isolate/src ./node_modules/@mosetta/isolate/src/
COPY packages/node-host/package.json ./node_modules/@mosetta/node-host/
COPY packages/node-host/src ./node_modules/@mosetta/node-host/src/
COPY --from=host-build /opt/workerd-entry.mjs /opt/import-objects.mjs ./deploy/vps/single/
ENTRYPOINT ["node", "/app/deploy/vps/single/workerd-entry.mjs"]

# Override this empty stage with a trusted --build-context sql-native=... .
FROM scratch AS sql-native
FROM runtime AS embedded-runtime
ARG TARGETARCH
COPY --from=sql-native /${TARGETARCH}/sqld.node /${TARGETARCH}/sqld.node.sha256 /${TARGETARCH}/libsql-notices.txt /opt/mosetta/
COPY packages/sql/package.json ./node_modules/@mosetta/sql/
COPY packages/sql/src ./node_modules/@mosetta/sql/src/

FROM ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67 AS sql
FROM runtime AS single
COPY --from=sql /bin/sqld /usr/local/bin/
COPY --from=web /usr/bin/caddy /usr/local/bin/
COPY --from=build /opt/mosetta-seed /opt/mosetta-seed
COPY packages/tenancy/migrations ./migrations
COPY deploy/vps/build-seeds.mjs deploy/vps/seed.mjs deploy/vps/seed-mutable-objects.mjs deploy/vps/garage-reader.mjs deploy/vps/template-theme.json ./deploy/vps/
COPY deploy/vps/init/entrypoint.mjs ./deploy/vps/init/
COPY packages/vps/src/garagePublicReader.mjs packages/vps/src/mutableObjectKeys.mjs ./packages/vps/src/
COPY packages/sqlite-http/src/mutableObjects.mjs ./packages/sqlite-http/src/
COPY --from=build /opt/seed-release.mjs ./deploy/vps/seed-release.mjs
COPY --from=build /app/deploy/vps/single/run.mjs ./deploy/vps/single/
COPY deploy/vps/single/Caddyfile deploy/vps/single/cli.mjs ./
COPY --chmod=755 deploy/vps/single/mosetta-vps /usr/local/bin/
EXPOSE 80 443
ENTRYPOINT ["node", "/app/deploy/vps/single/run.mjs"]
