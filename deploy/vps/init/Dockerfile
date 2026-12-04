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
 && node packages/cli/bin/mosetta.mjs build --root apps/cabinet --out /opt/mosetta-seed/cabinet --no-typecheck --released /opt/mosetta-seed/platform/public/index.json --no-showcase \
 && node packages/cli/bin/mosetta.mjs build --root apps/api --out /opt/mosetta-seed/api --no-typecheck --released /opt/mosetta-seed/platform/public/index.json --no-showcase

FROM node:22-alpine
WORKDIR /app
ENV MOSETTA_MIGRATIONS_DIR=/app/migrations \
    MOSETTA_SEED_DIR=/opt/mosetta-seed \
    MOSETTA_CABINET_APP_DIR=/opt/mosetta-seed/cabinet-app
COPY deploy/vps/seed.mjs deploy/vps/seed-mutable-objects.mjs deploy/vps/garage-reader.mjs ./deploy/vps/
COPY deploy/vps/init/entrypoint.mjs ./deploy/vps/init/entrypoint.mjs
COPY packages/vps/src/garagePublicReader.mjs packages/vps/src/mutableObjectKeys.mjs ./packages/vps/src/
COPY packages/sqlite-http/src/mutableObjects.mjs ./packages/sqlite-http/src/
COPY packages/tenancy/migrations ./migrations
COPY apps/cabinet/pages /opt/mosetta-seed/cabinet-app/pages
COPY apps/playground/pages /app/apps/playground/pages
COPY apps/playground/prefabs /app/apps/playground/prefabs
COPY --from=build /opt/mosetta-seed /opt/mosetta-seed
ENTRYPOINT ["node", "/app/deploy/vps/init/entrypoint.mjs"]
