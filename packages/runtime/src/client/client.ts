// browser-protocol layer (framework-agnostic half of the former @distrojs/client).
// Lived in @distrojs/core until 2026-07: DI tokens belong next to the runtime that publishes
// their values — moving them here broke the core↔di dependency cycle (core keeps pure models).
export * from './module';
export * from './tokens';
export * from './pageManager';
export * from './headWriter';
export * from './appContainer';
export * from './serverRender';
export * from './getIsClient';
export * from './refs';
