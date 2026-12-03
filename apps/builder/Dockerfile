# The build container's image: node and the builder with its dependencies, as `pnpm deploy` lays
# them out (image.mjs prepares the directory this is built from — the workspace's packages copied
# in, nothing linked). wrangler builds it for linux/amd64 — what Cloudflare Containers run.
ARG BUILDER_CONTEXT=prepared
FROM scratch AS prepared
COPY . /app/

FROM node:24-slim AS workspace
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/builder ./apps/builder
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate \
  && pnpm install --filter @mosetta/builder... --frozen-lockfile --ignore-scripts \
  && pnpm --filter @mosetta/builder deploy --prod /app

FROM ${BUILDER_CONTEXT} AS app
FROM docker:28-cli AS docker-client
FROM node:24-slim
COPY --from=docker-client /usr/local/bin/docker /usr/local/bin/docker
# pnpm installs a palette's dependencies by its lock for a build from sources (sources.mjs)
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_PROJECT_SPEC=0 COREPACK_DEFAULT_TO_LATEST=0 COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate && pnpm --version
# Install the target-architecture native esbuild binary separately from the host-built node_modules
# copied by `pnpm deploy` (e.g. macOS host -> linux/amd64 container).
RUN mkdir -p /opt/esbuild \
  && cd /opt/esbuild \
  && ARCH=$([ "$(uname -m)" = "aarch64" ] && echo arm64 || echo x64) \
  && npm init -y >/dev/null \
  && npm install --no-audit --no-fund "@esbuild/linux-${ARCH}@0.24.2" \
  && ln -s "/opt/esbuild/node_modules/@esbuild/linux-${ARCH}/bin/esbuild" /usr/local/bin/esbuild
ENV ESBUILD_BINARY_PATH=/usr/local/bin/esbuild
WORKDIR /app
COPY --from=app /app/ .
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
# a `standard-2` instance (1 vCPU, 6 GiB): heap far beyond what a whole distribution's build needs
# (~330 MB, plus ~100 MB of buffers)
CMD ["node", "--max-old-space-size=3072", "server.mjs"]
