# Mosetta Database Load & Chaos Stress Harness

Reproducible CLI and scenario suite for stress-testing Mosetta's database adapters across isolated local Docker stacks (`sqld` primary/replica, 2-shard `SQLD_SHARDS`, live backup/restore) and live staging environments (`stage-vps` on `mosetta.link`, `stage-cf` on `mosetta.dev`).

## Safety Guarantees

- **Fail-closed production guard:** `lib/safety.mjs` enforces an allowlist of non-production targets (`docker`, `stage-vps`, `stage-cf`). Any production domain (`mosetta.org`, `*.mosetta.app`) or unknown host throws immediately before any network call is made.
- **Automatic cleanup (`try/finally`):** Every temporary site (`stress-*`), program token (`db-stress-*`), and Docker network/container is tracked and torn down even on mid-run failure, with account quota checked before and after each scenario.
- **Secret redaction:** `E2E_SIGN_IN_SECRET` is loaded programmatically from the environment or `.mosetta/e2e-sign-in.secret` and redacted from logs and reports.

## Scenarios

1. **Concurrent writes (`stage-vps`, `stage-cf`):** Parallel waves (20–50 concurrent requests) of CAS draft edits, independent project page writes, and registry scope/role mutations measuring `2xx`, `409 Conflict`, `5xx`, `SQLITE_BUSY`, and D1 write-queue latency.
2. **Read-after-write race (`stage-vps`, `stage-cf`):** Tight cycles of draft edits, page publishes, and registry scope/role updates followed immediately by load-balanced reads to detect replica lag, stale reads, and transient `404` responses.
3. **Namespace lifecycle & `max-active-namespaces` (`docker` + `stage-vps`):** Isolated Docker `sqld` primary + replica stress above `SQLD_REPLICA_MAX_ACTIVE_NAMESPACES` (checking FD, RSS, absence of `gRPC Code 13` / `logger closed` loops, and namespace pool cache behavior) plus controlled sequential site lifecycle on `stage-vps`.
4. **Backup & restore under live load (`docker`):** Continuous concurrent writes to `default` registry + 5 project DBs (`app-*` and `internal-*`) while `@mosetta/backup` captures, verifies, and restores a snapshot onto a clean `sqld` instance, followed by `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and cross-DB referential checks.
5. **Two-shard `SQLD_SHARDS` mode (`docker`):** `HranaShardRouter` + 2 live `sqld` containers verifying deterministic routing, physical shard isolation, shard-1 survival while shard-0 is stopped, and shard-0 recovery.
6. **Cloudflare D1 & DO limits (`stage-cf`):** Hot-project concurrent read+write bursts, escalating payload size and block-count ramps, and clean quota teardown verification.

## Usage

```bash
# Unit tests for fail-closed guard, metrics, cleanup, and CLI parsing
pnpm run test:db-stress

# Local isolated Docker scenarios (3, 4, 5)
pnpm run db:stress -- --target docker --scenarios 3,4,5 --out /tmp/db-stress-docker.json

# Live stage-vps scenarios (1, 2, 3)
pnpm run db:stress -- --target stage-vps --scenarios 1,2,3 --concurrency 30 --iterations 15 --out /tmp/db-stress-vps.json

# Live stage-cf scenarios (1, 2, 6)
pnpm run db:stress -- --target stage-cf --scenarios 1,2,6 --concurrency 30 --iterations 15 --out /tmp/db-stress-cf.json
```
