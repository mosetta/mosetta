// @distrojs/router/core — the RUNNER-side entry: verdict types + zod wire-schema/validation,
// the store model (shared with the authoring surface) and the universal glue source.
// Router monoliths must NOT import this (it pulls zod); the authoring surface is the root export.
export * from './verdictTypes';
export * from './verdictSchema';
export * from './stores';
export * from './universalGlue';
