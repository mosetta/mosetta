// Portable WASM builds include full editor graphs, setup builds and compiler actions in workerd.
// Allow this budget per build in compound setups, independently of request, reload and UI deadlines.
export const COLD_BUILD_TIMEOUT = 240_000;
