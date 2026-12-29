import { path } from './nodeApi.mjs';

// Native esbuild may resolve imports the port did not match, e.g. ./helper.js
// backed by helper.ts. Keep compiler settings outside the build root out of
// those lookups. A project config can still opt into its parent via extends.
export function projectTsconfig(fileSystem, root, entry, watched) {
  if (!root) return {};
  const relative = path.relative(root, entry);
  let dir = relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? root : path.dirname(entry);
  for (;;) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const file = path.join(dir, name);
      watched?.add(file);
      if (fileSystem.exists(file)) return {};
    }
    const parent = path.dirname(dir);
    if (path.relative(root, dir) === '' || dir === parent) break;
    dir = parent;
  }
  return { tsconfigRaw: {} };
}
