# The build container's image: node and the builder with its dependencies, as `pnpm deploy` lays
# them out (image.mjs prepares the directory this is built from — the workspace's packages copied
# in, nothing linked). wrangler builds it for linux/amd64 — what Cloudflare Containers run.
FROM node:24-slim
WORKDIR /app
COPY . .
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
# a `standard-2` instance (1 vCPU, 6 GiB): heap far beyond what a whole distribution's build needs
# (~330 MB, plus ~100 MB of buffers)
CMD ["node", "--max-old-space-size=3072", "server.mjs"]
