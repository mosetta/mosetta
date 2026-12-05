import path from 'node:path';
import { gatherDocs } from '../../tools/docs/gather.mjs';
import { gatherGuides } from '../../tools/docs/guides.mjs';
import { docsSitePages } from '../../tools/docs/sitePages.mjs';

/** Generate the documentation pages from the same sources as the standalone docs tools. */
export async function systemPages({ version, editorVersion, uiVersion, assetUrl, tileSettings }) {
  const { repo, documented, index, knownTiles } = gatherDocs();
  const versions = new Map([
    ['@mosetta/docs', version],
    ['@mosetta/editor', editorVersion],
    ['@mosetta/ui-kit-react', uiVersion],
  ]);
  const ref = (pkg, tile) => `${pkg}@${versions.get(pkg)}/${tile}`;
  const pages = docsSitePages({
    repo,
    documented,
    index,
    guides: gatherGuides(),
    refs: {
      docs: (tile) => ref('@mosetta/docs', tile),
      ui: (tile) => ref('@mosetta/ui-kit-react', tile),
      tile(address) {
        const split = address.indexOf('/', address.indexOf('/') + 1);
        const pkg = address.slice(0, split);
        return split > 0 && knownTiles.has(address) && versions.has(pkg) ? ref(pkg, address.slice(split + 1)) : null;
      },
    },
    schemaOf: (module) => tileSettings?.get(module.address) ?? null,
    imageUrlOf: (file) => assetUrl(path.resolve(repo, file)),
  });
  return pages.map(({ name, route, meta, layout }) => ({
    kind: 'pages',
    name,
    document: {
      id: name,
      reference: ref('@mosetta/editor', 'page'),
      fallback: ref('@mosetta/editor', 'hostFallback'),
      pattern: route,
      ssr: true,
      meta,
      children: [layout],
    },
  }));
}
