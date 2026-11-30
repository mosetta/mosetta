# Mosetta self-hosted VPS edge runtime image (`ghcr.io/mosetta/runtime`).
# Build context: repository root.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
RUN pnpm install --filter @mosetta/vps... --frozen-lockfile --ignore-scripts
RUN node packages/vps/scripts/bundle.mjs

FROM public.ecr.aws/supabase/edge-runtime:v1.79.5
COPY --from=build /app/packages/vps/dist/main /app/main
EXPOSE 9000
CMD ["start", "--main-service", "/app/main", "--port", "9000"]
