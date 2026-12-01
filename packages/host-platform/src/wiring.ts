// Architectural invariants for portable host/platform wiring:
// - Zero Durable Objects, zero `cloudflare:*` imports, and zero `cf-connecting-ip` reads
//   (adapters inject `clientIp` from their ingress layer).
// - Inter-worker HTTP boundaries authenticate strictly with `x-mosetta-internal-secret`.
// - Subpath weight split is enforced by callers: `./host` omits tenancy and AI SDK, `./platform`
//   omits AI SDK, and `./orchestrators` is the only entrypoint importing AI SDK.
// - All DB writes use atomic `batch()` statements rather than lock tables or single-threaded actors.
/** Portable host, dedicated project, shared platform, and API gateway config builders and request handlers. */
export * from './wiring/hostWiring';
export * from './wiring/projectWiring';
export * from './wiring/platformWiring';
export * from './wiring/apiWiring';
