# syntax=docker/dockerfile:1
# Build from the repository root with --build-context workerd-native=/trusted/linux.
FROM node:24-slim AS cli
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --filter @mosetta/cli... --frozen-lockfile --ignore-scripts \
 && pnpm --filter @mosetta/cli deploy --prod /opt/cli

FROM caddy:2-alpine AS trust
FROM node:24-slim
COPY --from=trust /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ARG TARGETARCH
COPY --from=cli /opt/cli /opt/cli
COPY --from=workerd-native --chmod=755 /$TARGETARCH/workerd /$TARGETARCH/workerd.guard /opt/mosetta/
COPY --from=workerd-native /$TARGETARCH/workerd.sha256 /opt/mosetta/
RUN cd /opt/mosetta && sha256sum --check workerd.sha256
COPY --chmod=755 packages/isolate/native/node.sh /usr/local/bin/isolate-node
WORKDIR /project
USER node
ENTRYPOINT ["isolate-node", "/opt/cli/bin/mosetta.mjs"]
CMD ["dev", "--port", "0", "--no-typecheck"]
