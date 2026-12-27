# @mosetta/runtime-host

Unified Mosetta runtime host (`mosetta-rt`) built around a portable `JsEngine` / `HostOps` boundary and a thin upstream `denoland/rusty_v8` execution engine.

## Workspace Layout

- `native/crates/mosetta-host-api` — Serializable `JsEngine`, `HostOps`, `InvocationGrant`, `ExecutionLimits`, `ModuleGraph`, and SSRF policy (zero dependency on V8).
- `native/crates/mosetta-sql` — Multi-namespace embedded SQLite engine (`rusqlite`) with Group Commit, concurrent WAL reader pools, `_mosetta_migrations`, Hrana v2 pipeline support, and WAL-frame mTLS replication (zero dependency on V8).
- `native/crates/mosetta-storage` — Streaming self-host S3 storage with `.objects.sqlite` compatibility, pure-Rust AWS SigV4 (header + presigned URLs), CAS preconditions, `ListObjectsV2`, `vps_mutable_objects`, and garbage collection (zero dependency on V8).
- `native/crates/mosetta-host-ops` — Production `HostOps` implementation wiring `mosetta-sql`, `mosetta-storage`, scoped secrets, and SSRF-hardened outbound `fetch` (zero dependency on V8).
- `native/crates/mosetta-engine-v8` — Isolated V8 execution engine built on upstream `v8` (`denoland/rusty_v8`) with native ESM module loading, Web APIs, Web Crypto, streaming bodies, and CPU/OOM/wall-clock enforcement.
- `native/crates/mosetta-rt` — Unified `mosetta-rt` CLI binary (`version`, `selftest`, `bench-stage2`, `lab-bridge`).

## Commands

```bash
# Run full workspace tests (with V8)
cargo test --manifest-path native/Cargo.toml --workspace

# Run workspace tests without V8 (mock engine only)
cargo test --manifest-path native/Cargo.toml --workspace --no-default-features

# Run clippy with warnings denied
cargo clippy --manifest-path native/Cargo.toml --workspace --all-targets -- -D warnings
```
