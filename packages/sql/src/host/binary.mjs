import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';

const load = createRequire(import.meta.url);

// A loaded native module is cached by pathname. Never treat a changed file
// as an upgrade of code that is already mapped in this process.
let loaded;
export function loadBinding(binary, sha256) {
  if (typeof binary !== 'string' || !isAbsolute(binary) || !binary.endsWith('.node')) {
    throw new TypeError('Provide an absolute .node path in binary or MOSETTA_SQL_BINARY');
  }
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new TypeError('Provide the trusted SHA-256 in sha256 or MOSETTA_SQL_SHA256');
  }
  const path = realpathSync(binary);
  if (!path.endsWith('.node')) throw new TypeError('Expected a native .node file');
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (digest !== sha256.toLowerCase()) throw new Error('SQL binary SHA-256 mismatch');
  if (loaded) {
    if (loaded.digest !== digest || loaded.path !== path) throw new Error('Restart Node to change SQL binaries');
    return loaded.binding;
  }
  const binding = load(path);
  for (const name of ['start', 'stop', 'create', 'query', 'release', 'health', 'fence']) {
    if (typeof binding[name] !== 'function') throw new Error('Unsupported SQL binding');
  }
  loaded = { digest, path, binding };
  return binding;
}
