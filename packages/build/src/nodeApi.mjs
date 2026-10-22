/* eslint-disable no-restricted-imports -- the ONLY place in the build's core where `node:*` is allowed (node.mjs is the node host, not the core) */
import path from 'node:path';
import crypto from 'node:crypto';
import { builtinModules } from 'node:module';

/**
 * The showcase of standard library allowed to the builder.
 *
 * The rest of the package is FORBIDDEN by lint to import `node:*` — otherwise an environment
 * access sneaks in unnoticed and only surfaces in an isolate. Here the exception list is visible
 * in full, and each entry must stay true: these are **pure computations**, not environment
 * capabilities, and all three modules exist in workerd under `nodejs_compat` (verified on
 * `workerd@1.20260719.1`).
 *
 * If something else is ever needed, that is a reason not to add a line here but to ask whether
 * the new need is an ENVIRONMENT capability. Those go into the port (`BuildHost`), not this file.
 *
 * - `path`   — string math over paths, does no I/O;
 * - `crypto` — hashes (`sha1` for asset names, `sha256` for SRI), also a pure function of bytes;
 * - `builtinModules` — just a LIST OF NAMES: target-environment policy (the browser has no node builtins).
 */
export { path, crypto, builtinModules };
