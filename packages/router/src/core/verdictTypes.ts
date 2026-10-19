// What the RUNNER composes an isolate from (ADR-0053: there is no router — the runner decides
// where a request goes and builds these itself), and the words it exchanges with an isolate:
// the reserved module names, the recomposition and hand-over headers, the env fields a site reads.

// The four store kinds of an application. Physically four different base URLs in
// prod (buckets/CDN); in dev one origin derives all four bases (storesFromSingleOrigin):
//  - provider-public:    a provider's client statics (components, styles, images, public prefabs)
//  - provider-private:   a provider's server-action monoliths (+ framework isolate entries)
//  - content-public:     the app's live pages collection + the runtime files pages reference
//                        (system.js, bootstrap.js)
//  - content-private:    the app's drafts
export type TStoreName = 'provider-public' | 'provider-private' | 'content-public' | 'content-private';

// a store-qualified artifact reference: the RUNNER resolves it against its store registry (and
// attaches credentials for private stores) — instructions never carry URLs or secrets
export interface IArtifactRef {
  store: TStoreName;
  // which CODE SOURCE a provider-* ref is read from — a key of the runner's own registry;
  // omitted → the host. A key the registry does not hold resolves to nothing.
  provider?: string;
  // STORE-relative path, never an absolute URL (the runner builds every ref itself)
  path: string;
  // the artifact's integrity as the catalog names it (`sha256-…`): the runner checks what it
  // fetched against it — a CDN may still serve an older build under the same address
  integrity?: string;
}

// the reserved entry key: the runner's UNIVERSAL glue imports './module.js' and calls its
// `module.fetch` — every modules map MUST contain it. Glue itself is never named in instructions:
// every module kind carries its own aspect and exposes fetch, so the glue never differs.
export const ISOLATE_ENTRY_MODULE = 'module.js';

// "compose an isolate and hand it the request"
export interface ILineInstruction {
  // isolate cache key; the runner prefixes it with the project/provider so ids never collide
  cacheId: string;
  // in-isolate module name → store-qualified artifact ref. Must contain ISOLATE_ENTRY_MODULE —
  // the aspect-carrying entry. Sibling entries are importable inside the isolate by their map
  // names: isolates cannot eval fetched code, so a multi-file composition (SSR: renderer + the
  // page tree's server-built modules, each from its author's provider) can enter an isolate ONLY
  // through this map. Today's strategies emit single-entry maps — monoliths are self-contained.
  modules: Record<string, IArtifactRef>;
  // modules the RUNNER writes itself (name → source), composed beside the fetched ones: data an
  // isolate needs that is too large for its env (the catalog snapshot — CATALOG_MODULE)
  sources?: Record<string, string>;
  // becomes the target isolate's env. Created ONCE per cacheId — only isolate-level constants belong
  // here (PROVIDER_ORIGIN, small flags); per-request variability travels in the request. A Dynamic
  // Worker's env is capped at 1 MiB: anything that grows with the platform goes into `sources`.
  data?: Record<string, unknown>;
}

/**
 * A render that is NOT the page as published: it fell back to the empty shell, linked without a
 * module it could not get, or shipped its head before its actions settled. Served to the reader
 * (better than nothing) but never kept at the edge — the next request tries again. Set by the
 * site isolate, read and removed by the runner.
 */
export const DEGRADED_HEADER = 'x-mosetta-degraded';

/** the catalog snapshot of a site isolate, as a module beside the code (`export default [...]`) */
export const CATALOG_MODULE = 'catalog.js';
/** the env field naming that module */
export const CATALOG_MODULE_ENV = 'CATALOG_MODULE';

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
/**
 * The site's ENGINE is not the page's (ADR-0053): the page's root names another ssr facet. The
 * site answers the runner with this header and the facet's id; the runner replays the request
 * in the site of that engine (hop = 1) and remembers the address for it.
 */
export const SITE_ENGINE_HEADER = 'x-mosetta-site-engine';
/** the env field a site isolate learns its own engine (the ssr facet it is composed with) from */
export const SITE_ENGINE_ENV = 'SITE_ENGINE';
/** the env field a site isolate learns its own map from: the module ids composed into it */
export const COMPOSED_ENV = 'COMPOSED';
/**
 * The content's generation as the runner read it for THIS request (the marker every publish
 * rewrites). A site isolate keeps what it read of the live site for as long as the generation
 * stays the same, and drops it when another one arrives — the isolate itself lives on: it is
 * named by its code and its set, not by the content (ADR-0053). Set by the runner only.
 */
export const CONTENT_GENERATION_HEADER = 'x-mosetta-content-generation';
