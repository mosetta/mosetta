FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY apps/api ./apps/api
COPY deploy/vps/seed-release.mjs ./deploy/vps/seed-release.mjs
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN packages/cli/node_modules/.bin/esbuild deploy/vps/seed-release.mjs --bundle --platform=node --format=esm --outfile=/opt/seed-release.mjs
COPY deploy/vps/build-seeds.mjs ./deploy/vps/
RUN node deploy/vps/build-seeds.mjs /opt/mosetta-seed

FROM node:22-alpine
WORKDIR /app
ENV MOSETTA_MIGRATIONS_DIR=/app/migrations \
    MOSETTA_SEED_DIR=/opt/mosetta-seed
COPY deploy/vps/build-seeds.mjs deploy/vps/seed.mjs deploy/vps/seed-mutable-objects.mjs deploy/vps/garage-reader.mjs ./deploy/vps/
COPY --from=build /opt/seed-release.mjs ./deploy/vps/seed-release.mjs
COPY deploy/vps/init/entrypoint.mjs ./deploy/vps/init/entrypoint.mjs
COPY packages/vps/src/garagePublicReader.mjs packages/vps/src/mutableObjectKeys.mjs ./packages/vps/src/
COPY packages/sqlite-http/src/mutableObjects.mjs ./packages/sqlite-http/src/
COPY packages/tenancy/migrations ./migrations
COPY deploy/vps/template-theme.json ./deploy/vps/
COPY --from=build /opt/mosetta-seed /opt/mosetta-seed
ENTRYPOINT ["node", "/app/deploy/vps/init/entrypoint.mjs"]
