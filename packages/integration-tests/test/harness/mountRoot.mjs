import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Mount the page root the way the script facet's startAndMount does: unconditional
// hydrateRoot of the root module's Component — with react/react-dom resolved through the SAME
// factory module loader space the tree's modules linked against.
export async function mountRoot({ moduleLoader, loader, distro, rootEl, page }) {
  const depsDir = path.join(distro, 'deps');
  const depDir = (re, subpath) => {
    const match = fs.readdirSync(depsDir).find((d) => re.test(d));
    if (!match) throw new Error(`dependency artifact matching ${re} not found in ${depsDir}`);
    const file = typeof subpath === 'function' ? subpath(match) : (subpath ?? `${match}.js`);
    return moduleLoader.import(pathToFileURL(path.join(depsDir, match, file)).href);
  };
  const react = await depDir(/^react@/);
  const reactDomClient = await depDir(/^react-dom@/, 'client.js');
  const Root = loader.get(page.reference).module.Component;
  if (typeof Root !== 'function') throw new Error(`root module ${page.reference} has no Component export`);
  const createElement = react.createElement ?? react.default?.createElement;
  const hydrateRoot = reactDomClient.hydrateRoot ?? reactDomClient.default?.hydrateRoot;
  return hydrateRoot(rootEl, createElement(Root, { moduleTreeNode: page }));
}
