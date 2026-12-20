# syntax=docker/dockerfile:1
# Standalone Node image for an application using @mosetta/isolate. Build from
# the package directory with --build-context workerd-native=/trusted/linux.
FROM caddy:2-alpine AS trust
FROM node:24-slim
COPY --from=trust /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ARG TARGETARCH
WORKDIR /app
COPY package.json ./node_modules/@mosetta/isolate/
COPY src ./node_modules/@mosetta/isolate/src/
COPY --from=workerd-native --chmod=755 /$TARGETARCH/workerd /$TARGETARCH/workerd.guard /opt/mosetta/
COPY --from=workerd-native /$TARGETARCH/workerd.sha256 /opt/mosetta/
RUN cd /opt/mosetta && sha256sum --check workerd.sha256
COPY --chmod=755 native/node.sh /usr/local/bin/isolate-node
USER node
ENTRYPOINT ["isolate-node"]
