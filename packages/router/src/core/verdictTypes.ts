// Verdict — the router module's ONLY output. Deliberately zod-free: this file is
// bundled into every router monolith (strategies construct verdicts), while the zod wire-schema
// (verdictSchema.ts) is bundled only into the RUNNER, which validates every router response.

export const VERDICT_VERSION = 1;

// The four store kinds of an application. Physically four different base URLs in
// prod (buckets/CDN); in dev one origin derives all four bases (storesFromSingleOrigin):
//  - provider-public:    a provider's client statics (components, styles, images, public prefabs)
//  - provider-private:   a provider's server-action monoliths (+ framework isolate entries)
//  - content-public:     the app's live pages collection + the runtime files pages reference
//                        (system.js, bootstrap.js)
//  - content-private:    the app's drafts + the router artifact
export type TStoreName = 'provider-public' | 'provider-private' | 'content-public' | 'content-private';

// a store-qualified artifact reference: the RUNNER resolves it against its store registry (and
// attaches credentials for private stores) — verdicts never carry URLs or secrets
export interface IModuleRef {
  store: TStoreName;
  // which provider (origin) for provider-* stores; omitted → the app's primary provider.
  // The runner only accepts origins present in its registry (allowlist).
  provider?: string;
  // STORE-relative path (never an absolute URL — enforced by the runner schema)
  path: string;
}

// the reserved entry key: the runner's UNIVERSAL glue imports './module.js' and calls its
// `module.fetch` — every modules map MUST contain it. Glue itself is never named in verdicts:
// every module kind carries its own aspect and exposes fetch, so the glue never differs.
export const ISOLATE_ENTRY_MODULE = 'module.js';

// "compose an isolate and hand it the request"
export interface IIsolateInstruction {
  // isolate cache key; the runner prefixes it with the project/provider so ids never collide
  cacheId: string;
  // in-isolate module name → store-qualified artifact ref. Must contain ISOLATE_ENTRY_MODULE —
  // the aspect-carrying entry. Sibling entries are importable inside the isolate by their map
  // names: isolates cannot eval fetched code, so a multi-file composition (SSR: renderer + the
  // page tree's server-built modules, each from its author's provider) can enter an isolate ONLY
  // through this map. Today's strategies emit single-entry maps — monoliths are self-contained.
  modules: Record<string, IModuleRef>;
  // becomes the target isolate's env. Created ONCE per cacheId — only isolate-level constants belong
  // here (PROVIDER_ORIGIN, a live page's doc); per-request variability travels in the request itself.
  data?: Record<string, unknown>;
}

export interface IIsolateVerdict {
  isolate: IIsolateInstruction;
}

// "answer without an isolate" — small JSON-described responses: errors, redirects. Not for streaming.
export interface IRespondInstruction {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface IRespondVerdict {
  respond: IRespondInstruction;
}

// what a strategy returns (null → try the next strategy)
export type TRouterVerdict = IIsolateVerdict | IRespondVerdict;

// what actually crosses the isolate boundary — the glue stamps the protocol version
export type TWireVerdict = TRouterVerdict & { v: typeof VERDICT_VERSION };

// Recomposition: the target isolate may answer NOT the client but the runner —
// "recompose me with these extra modules". The response is marked by a header, the body is a
// tar container: RECOMPOSE_MANIFEST_ENTRY ({ modules: [{entry, name, type}] }) + module
// entries. The runner validates names/size, composes a NEW isolate (the static set + the
// reported modules) and REPLAYS the original request. hop = 1: phase 2 cannot request a third
// composition.
export const RECOMPOSE_HEADER = 'x-mosetta-recompose';
export const RECOMPOSE_MANIFEST_ENTRY = 'recompose.json';
// marker of a REPLAYED request: the phase-2 isolate must use the reported modules and fail
// clearly if they are missing — a second recompose request is forbidden (hop = 1)
export const RECOMPOSED_HEADER = 'x-mosetta-recomposed';
// Recomposition BY REFERENCE (ADR-0052): the site isolate answers the runner with the ids of the
// catalog's modules it lacks for a page (JSON `{ ids }`), not with code — the runner takes them
// from the public code store, composes the site anew with them and replays (hop = 1); it keeps
// what was learned for the site until the code changes.
export const RECOMPOSE_REFS_HEADER = 'x-mosetta-recompose-refs';
/** the env field a site isolate learns its own map from: the module ids composed into it */
export const COMPOSED_ENV = 'COMPOSED';
/** the env field a site isolate learns the content generation its name carries from */
export const CONTENT_GENERATION_ENV = 'CONTENT_GENERATION';

export function isolateVerdict(isolate: IIsolateInstruction): IIsolateVerdict {
  return { isolate };
}

export function respondVerdict(respond: IRespondInstruction): IRespondVerdict {
  return { respond };
}
