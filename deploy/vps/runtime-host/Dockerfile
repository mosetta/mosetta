# Minimal runtime container image for the unified Mosetta Rust runtime (`mosetta-rt`).
# Expects a verified platform binary in the `rt-native` build context:
#   rt-native/<TARGETARCH>/mosetta-rt
#   rt-native/<TARGETARCH>/mosetta-rt.sha256
# Builds standalone production platform bundles (`platform.mjs`, `api.mjs`, `auth.mjs`,
# `bundles-manifest.json` with SHA-256 digests) into `/opt/mosetta/bundles` so `mosetta-rt serve`
# runs directly without an external bootstrap process.
FROM node:22-bookworm-slim AS bundle-builder

WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile --ignore-scripts \
  && node packages/runtime-host/scripts/buildPlatformBundles.mjs --out /opt/mosetta/bundles --minify \
  && test -f /opt/mosetta/bundles/bundles-manifest.json \
  && test -f /opt/mosetta/bundles/platform.mjs \
  && test -f /opt/mosetta/bundles/api.mjs \
  && test -f /opt/mosetta/bundles/auth.mjs

# Export only the five release files for byte comparison on another builder.
FROM scratch AS bundles
COPY --from=bundle-builder /opt/mosetta/bundles /opt/mosetta/bundles

# CI Linux binaries refer to GLIBC_2.39. Keep the final runtime compatible
# even when using prebuilt binaries and an older Node toolchain for bundling.
FROM debian:trixie-slim

ARG TARGETARCH

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home --shell /usr/sbin/nologin mosetta \
  && mkdir -p /opt/mosetta/bundles /data/sql /data/storage /run/sql-tls \
  && chown -R 1000:1000 /data

COPY --from=rt-native ${TARGETARCH}/mosetta-rt /opt/mosetta/mosetta-rt
COPY --from=rt-native ${TARGETARCH}/mosetta-rt.sha256 /opt/mosetta/mosetta-rt.sha256
COPY --from=bundles --chown=0:0 /opt/mosetta/bundles /opt/mosetta/bundles

RUN cd /opt/mosetta \
  && sha256sum --check mosetta-rt.sha256 \
  && chmod 0755 mosetta-rt bundles \
  && chmod 0644 mosetta-rt.sha256 bundles/*

USER 1000:1000
WORKDIR /data

# Fail the build if an unprivileged host could replace code or cannot read it.
RUN test -w /data/sql && test -w /data/storage \
  && test ! -w /opt/mosetta && test ! -w /opt/mosetta/bundles \
  && test ! -w /opt/mosetta/mosetta-rt \
  && test -r /opt/mosetta/bundles/bundles-manifest.json \
  && /opt/mosetta/mosetta-rt version

EXPOSE 8080 8443 9000 9001 5001

HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=6 \
  CMD curl -fsS http://127.0.0.1:9001/__mosetta_vps_health__ >/dev/null || exit 1

ENTRYPOINT ["/opt/mosetta/mosetta-rt"]
CMD ["serve", "--public", "0.0.0.0:9000", "--internal", "0.0.0.0:9001", "--sql-dir", "/data/sql", "--storage-dir", "/data/storage", "--bundles-dir", "/opt/mosetta/bundles"]
