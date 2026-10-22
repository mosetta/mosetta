# The build container's image: node and the builder with its dependencies, as `pnpm deploy` lays
# them out (image.mjs prepares the directory this is built from — the workspace's packages copied
# in, nothing linked). wrangler builds it for linux/amd64 — what Cloudflare Containers run.
FROM node:24-slim
# pnpm installs a palette's dependencies by its lock for a build from sources (sources.mjs)
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate && pnpm --version
WORKDIR /app
COPY . .
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
# a `standard-2` instance (1 vCPU, 6 GiB): heap far beyond what a whole distribution's build needs
# (~330 MB, plus ~100 MB of buffers)
CMD ["node", "--max-old-space-size=3072", "server.mjs"]
