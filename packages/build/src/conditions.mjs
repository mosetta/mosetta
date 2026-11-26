/**
 * `exports` conditions of the target environments.
 *
 * Conditions are a statement about the TARGET, not a property of the resolver. A dual package's
 * `require` and `import` branches are different files, and if the condition is not set it gets
 * picked as a side effect of what the resolver is written with: `createRequire` always says
 * "I am require, I am node" about itself, even when building code for the browser. The failure
 * is silent — the build passes, things break later.
 *
 * That is why the policy lives here, apart from the mechanics, and is visible as a whole.
 */

// Client artifacts execute in the browser AND in ssr isolates (`@mosetta/runtime/loader`, workerd) —
// it is the same artifact set. The browser ESM branch suits both environments: it contains no
// node specifics by construction.
export const CLIENT_CONDITIONS = ['browser', 'import'];

// A private monolith is a self-contained ESM targeting Web API (`platform: 'neutral'`). We do
// not claim `browser` here: the monolith executes in an isolate, not in a document, and a
// package's browser branch may pull DOM dependencies.
export const MONOLITH_CONDITIONS = ['import'];
