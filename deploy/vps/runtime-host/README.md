# Mosetta Unified Rust Runtime (`mosetta-rt`) VPS Deployment

This directory provides the minimal TLS terminator (`Caddyfile.rt`) and container image (`Dockerfile`) for running the unified `mosetta-rt` runtime on a self-hosted VPS.

## Architecture

- **Caddy (`Caddyfile.rt`)**: Pure HTTPS terminator with `on_demand_tls` gated by `mosetta-rt`'s internal fail-closed `/__mosetta_vps_tls_ask__` endpoint (`:9001`), forwarding all HTTP/1.1+2 traffic to a single `mosetta-rt:9000` upstream. Zero static-bucket, CORS, `index.json`, or security-header logic lives in Caddy.
- **`mosetta-rt`**: Single binary providing:
  - Unified HTTP/1.1 + HTTP/2 ingress (`code.*`, `cdn.*`, `s3.*` served directly with zero V8 invocations; perimeter guards; security headers; CORS; `EdgeHtmlCache`; sliding-window rate limiter; SSE streaming).
  - Multi-threaded `rusty_v8` isolate pool with fair admission and granular LRU eviction.
  - Embedded multi-namespace SQLite (`mosetta-sql`) with Group Commit and mTLS WAL replication (`primary` → `replica`).
  - Streaming self-host S3 storage (`mosetta-storage`) 100% compatible with `.objects.sqlite` (`digest:v1`) and `vps_mutable_objects`.
  - Built-in DR backup (`mosetta-rt backup` / `verify` / `restore` / `backup-prune`).

## Ports

- `9000`: Public HTTP/1.1 + HTTP/2 listener (fronted by Caddy TLS).
- `9001`: Internal loopback/private listener (`/__mosetta_vps_health__`, `/__mosetta_vps_tls_ask__`, `/__mosetta_vps_cluster__/events`, `/__mosetta_rt_control__/*`). Never expose publicly.
- `5001`: Private mTLS WAL replication listener (primary only, WireGuard/private network).

## Building the container image

```sh
docker buildx build \
  --build-context rt-native=/path/to/rt-artifacts \
  -f deploy/vps/runtime-host/Dockerfile \
  -t mosetta-rt:local .
```
