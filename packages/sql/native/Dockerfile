# syntax=docker/dockerfile:1
# Build from packages/sql on the target architecture. The final stage exports files only.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS node
FROM rust:1.85.0-slim-bookworm@sha256:1829c432be4a592f3021501334d3fcca24f238432b13306a4e62669dec538e52 AS build
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/include/node /usr/local/include/node
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates clang cmake file git libclang-dev libssl-dev \
    pkg-config protobuf-compiler python3 tcl && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY native/build.sh native/
COPY native/patches/ native/patches/
COPY native/addon/Cargo.toml native/addon/Cargo.lock native/addon/shim.c native/addon/query.h native/addon/
COPY native/addon/src/ native/addon/src/
ARG JOBS=4
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    OUTPUT_DIR=/out JOBS="$JOBS" bash native/build.sh release

FROM scratch AS sql-native
ARG TARGETARCH
COPY --from=build /out/ /${TARGETARCH}/
