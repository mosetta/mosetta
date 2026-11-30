FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY packages/core ./packages/core
COPY packages/stores ./packages/stores
COPY packages/tar ./packages/tar
COPY packages/sqlite-http ./packages/sqlite-http
COPY packages/s3-media ./packages/s3-media
COPY packages/backup ./packages/backup
RUN npm install --no-save --no-audit --no-fund esbuild@0.25.5 && node packages/backup/scripts/bundleCli.mjs

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/packages/backup/dist/backup.mjs ./backup.mjs
ENTRYPOINT ["node", "/app/backup.mjs"]
CMD ["daemon"]
