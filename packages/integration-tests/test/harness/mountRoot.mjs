import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Mount the page root the way the script facet's startAndMount does: unconditional
// hydrateRoot of the root module's Component — with react/react-dom resolved through the SAME
// SystemJS space the tree's modules linked against. A node-required react-dom would be a SECOND
// react instance whose hooks dispatcher the modules never see — the exact two-react failure the
// script-facet design exists to avoid.
export async function mountRoot({ System = globalThis.System, loader, distro, rootEl, page }) {
  const depDir = path.join(distro, 'modules'); // flat layout (all entities under modules/)
  const depNs = (re) => {
    const full = fs.readdirSync(depDir).find((d) => re.test(d));
    if (!full) throw new Error(`dependency artifact matching ${re} not found in ${depDir}`);
    return System.import(pathToFileURL(path.join(depDir, full, `${full}.js`)).href);
  };
  const react = await depNs(/_n_react_v_/);
  const reactDomClient = await depNs(/_n_react-dom_client_v_/);
  const Root = loader.get(page.reference).module.Component;
  if (typeof Root !== 'function') throw new Error(`root module ${page.reference} has no Component export`);
  // the root handle goes back so a test can UNMOUNT — simulating a reload (remount = fresh DI)
  return reactDomClient.hydrateRoot(rootEl, react.createElement(Root, { moduleTreeNode: page }));
}
