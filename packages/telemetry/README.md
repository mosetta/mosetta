# @mosetta/telemetry

Portable telemetry, distributed route tracing, client batching, ingest gateway, and storage adapters (ClickHouse HTTP and in-memory ring buffer) for Mosetta.

## Subpaths

- `@mosetta/telemetry-core` exposes the event emitter, trace IDs, redaction, and the event sink contract. The host uses `/query` for MQL and `/remote` for collector transport. Install `@mosetta/telemetry-app` separately to add Workbench pages and MCP tools.

- `@mosetta/telemetry` — core event types, UUIDv7 trace IDs, secret redaction and attribute limits, `RequestTrace` server envelope, and `ITelemetry` handle helpers.
- `@mosetta/telemetry/token` — WebCrypto HMAC-SHA256 ingest token signing/verification and cookie-less daily visitor hashing.
- `@mosetta/telemetry/client` — browser batcher (`sendBeacon` / `keepalive` fetch, periodic flush, fast error flush, `pagehide`, global error listeners).
- `@mosetta/telemetry/memory` — in-memory ring store with full query/attribute filtering, pipeline transition graph calculation, and live tail subscriptions.
- `@mosetta/telemetry/clickhouse` — zero-dependency HTTP ClickHouse store with gzip batch inserts, JSON subcolumn filtering, Bloom filter indexes, TTL migrations, and pipeline queries.
- `@mosetta/telemetry/ingest` — runtime-agnostic HTTP ingest gateway with HMAC verification, rate limiting, bot filtering, drop-on-overload batching, query/pipeline endpoints, and SSE live tail.
- `@mosetta/telemetry/ingest-node` — Node 22 HTTP server wrapper and standalone entrypoint for the `telemetry-ingest` service.
