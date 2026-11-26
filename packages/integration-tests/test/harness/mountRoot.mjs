import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Mount the page root the way the script facet's startAndMount does: unconditional
// hydrateRoot of the root module's Component — with react/react-dom resolved through the SAME
// factory module loader space the tree's modules linked against.
export async function mountRoot({ moduleLoader, loader, distro, rootEl, page }) {
  const depDir = path.join(distro, 'modules');
  const depNs = (re) => {
    const full = fs.readdirSync(depDir).find((d) => re.test(d));
    if (!full) throw new Error(`dependency artifact matching ${re} not found in ${depDir}`);
    return moduleLoader.import(pathToFileURL(path.join(depDir, full, `${full}.js`)).href);
  };
  const react = await depNs(/_n_react_v_/);
  const reactDomClient = await depNs(/_n_react-dom_client_v_/);
  const Root = loader.get(page.reference).module.Component;
  if (typeof Root !== 'function') throw new Error(`root module ${page.reference} has no Component export`);
  const createElement = react.createElement ?? react.default?.createElement;
  const hydrateRoot = reactDomClient.hydrateRoot ?? reactDomClient.default?.hydrateRoot;
  return hydrateRoot(rootEl, createElement(Root, { moduleTreeNode: page }));
}
