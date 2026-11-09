// The runtime package ships plain JS (bundled into bootstrap.js) — untyped on purpose
declare module '@mosetta/runtime/resolver';
declare module '@mosetta/runtime/naming';

// the build is plain JS (an .mjs port shared with the forge) — its tests read it untyped
declare module '*.mjs';
