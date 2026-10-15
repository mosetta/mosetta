import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The build's `evaluate` capability, in node: a self-contained ESM module the build bundled (a
// block's settings schema with what turns it into JSON Schema) run in this process, its exports
// handed back. The build itself runs nothing — this is the host's to give.
export async function evaluateModule(jsCode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-evaluate-'));
  const file = path.join(dir, 'module.mjs');
  fs.writeFileSync(file, jsCode);
  try {
    return { ...(await import(pathToFileURL(file).href)) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
