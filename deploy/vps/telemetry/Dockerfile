FROM node:22-alpine AS build
WORKDIR /app
COPY packages/telemetry ./packages/telemetry
RUN npm install -g esbuild@0.25.5 && node packages/telemetry/scripts/bundleIngest.mjs

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/packages/telemetry/dist/ingest.mjs ./ingest.mjs
EXPOSE 9100
CMD ["node", "ingest.mjs"]
