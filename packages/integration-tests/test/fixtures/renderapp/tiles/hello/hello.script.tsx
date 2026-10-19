// An EARLY SCRIPT facet: runs at page load as a SystemJS entry — no mounting.
// Marks a global so tests can pin that non-root script facets execute.
(globalThis as Record<string, unknown>).__helloEarlyScript = true;

export {};
