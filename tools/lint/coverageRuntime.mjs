// The merge job runs on the same OS, architecture and Node major as the shards.
// Preserve pnpm's relative links, including peer dependency variants, in the tarball.
import { readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const store = resolve('node_modules/.pnpm');
const roots = ['node_modules/vitest', 'node_modules/@vitest/coverage-v8'];
const packages = new Set();

function include(link) {
  const name = relative(store, realpathSync(link)).split(sep)[0];
  if (!name || name === '..' || name === 'node_modules') throw new Error('Expected an isolated pnpm package at ' + link);
  if (packages.has(name)) return;
  packages.add(name);
  visitLinks(join(store, name, 'node_modules'));
}

function visitLinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) include(path);
    else if (entry.name.startsWith('@') && entry.isDirectory()) visitLinks(path);
  }
}

for (const root of roots) include(root);
for (const path of [...roots, ...Array.from(packages, name => join('node_modules/.pnpm', name))]) {
  console.log(path);
}
