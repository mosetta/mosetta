// The component-facing surface of @distrojs/runtime (the package ROOT export): built into the
// dependency closure as a System artifact; asset imports resolve to `__asset(rel, import.meta.url)`.
// Default: resolve the co-located asset against the module's own URL (relocatable, no baked origin).
// Override app-wide via setAssetResolver (e.g. point assets at a CDN / a provider / transform).
let resolver = (rel, base) => new URL(rel, base).href;

export function setAssetResolver(fn) {
  resolver = fn;
}

export function __asset(rel, base) {
  return resolver(rel, base);
}
