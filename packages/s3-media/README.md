# @mosetta/s3-media

Portable S3-compatible media storage backend for `@mosetta/media`.

- **Zero provider runtime lock-in**: built purely on standard Web Fetch, Web Crypto (`crypto.subtle`), Web Streams, and a pure-TypeScript incremental FIPS 180-4 SHA-256 hasher. Runs identically in Deno / `supabase/edge-runtime`, Node 22+, `workerd`, and browsers.
- **Split endpoints**: supports a separate internal S3 endpoint (e.g. `http://garage:3900/`) for server-to-S3 traffic and a browser-reachable presign endpoint (e.g. `https://s3.example.com/`) for SigV4 presigned `PUT` URLs.
- **Full media security invariants**: enforces private/public bucket separation, binding physical fingerprint verification, conditional `If-Match` / `If-None-Match: *` writes with `412` idempotency verification, bounded streaming SHA-256 verification, and read lease confirmation with HTTP `Range` support.
