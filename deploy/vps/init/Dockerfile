FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/platform ./apps/platform
COPY apps/cabinet ./apps/cabinet
COPY apps/api ./apps/api
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN node packages/cli/bin/mosetta.mjs build --root apps/platform --out /opt/mosetta-seed/platform --no-typecheck --no-released --no-showcase \
 && node packages/cli/bin/mosetta.mjs build --root apps/cabinet --out /opt/mosetta-seed/cabinet --no-typecheck --released /opt/mosetta-seed/platform/public/modules.json --no-showcase \
 && node packages/cli/bin/mosetta.mjs build --root apps/api --out /opt/mosetta-seed/api --no-typecheck --released /opt/mosetta-seed/platform/public/modules.json --no-showcase

FROM node:22-alpine
WORKDIR /app
COPY deploy/vps/init/entrypoint.mjs ./entrypoint.mjs
COPY packages/tenancy/migrations ./migrations
COPY --from=build /opt/mosetta-seed /opt/mosetta-seed
ENTRYPOINT ["node", "/app/entrypoint.mjs"]
