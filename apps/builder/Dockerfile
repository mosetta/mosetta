# The build container's image: node and the builder with its dependencies, as `pnpm deploy` lays
# them out (image.mjs prepares the directory this is built from — the workspace's packages copied
# in, nothing linked). wrangler builds it for linux/amd64 — what Cloudflare Containers run.
FROM node:24-slim
WORKDIR /app
COPY . .
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
# a `basic` instance has 1 GiB: room for the heap a full distribution's build needs (~330 MB) and
# its buffers (~100 MB), with the rest for node itself
CMD ["node", "--max-old-space-size=768", "server.mjs"]
