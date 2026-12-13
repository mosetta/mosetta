import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBlueprintRef, formatBlueprintRef } from '../../packages/core/src/naming.mjs';

const workbenchApp = fileURLToPath(new URL('../../apps/cabinet/pages/', import.meta.url));

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function sharedVersions() {
  const [{ version: editorVersion }, { version: uiVersion }] = await Promise.all([
    readJson(new URL('../../packages/editor/package.json', import.meta.url)),
    readJson(new URL('../../node_modules/@mosetta/ui-kit-react/package.json', import.meta.url)),
  ]);
  return { editorVersion, uiVersion };
}

function portableBlueprint(document, { palette, version, editorVersion, uiVersion }) {
  const shared = new Map([['@mosetta/editor', editorVersion], ['@mosetta/ui-kit-react', uiVersion]]);
  return JSON.parse(JSON.stringify(document), (key, value) => {
    if ((key !== 'reference' && key !== 'fallback') || typeof value !== 'string') return value;
    const ref = parseBlueprintRef(value);
    if (ref?.pkg === '@mosetta/cabinet') {
      if (palette === ref.pkg) return formatBlueprintRef({ ...ref, version });
      const tile = ref.tile === 'main' ? 'page' : ref.tile === 'fallback' ? 'hostFallback' : null;
      if (!tile) throw new Error(`The shared Workbench cannot use cabinet tile ${value}`);
      return formatBlueprintRef({ ...ref, pkg: '@mosetta/editor', tile, version: editorVersion });
    }
    return ref && ref.facet !== 'prefab' && shared.has(ref.pkg)
      ? formatBlueprintRef({ ...ref, version: shared.get(ref.pkg) }) : value;
  });
}

async function workbenchPages(release) {
  const dirs = (await readdir(workbenchApp, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^workbench[A-Za-z]*$/.test(entry.name))
    .map((entry) => entry.name).sort();
  return Promise.all(dirs.map(async (name) => {
    const { live, locked } = await readJson(path.join(workbenchApp, name, 'page.json'));
    if (!locked || !Number.isInteger(live)) throw new Error(`Invalid shared Workbench page: ${name}`);
    const document = await readJson(path.join(workbenchApp, name, 'versions', live + '.json'));
    return { kind: 'pages', name, locked, document: portableBlueprint(document, release) };
  }));
}

function mcpPage(editorVersion) {
  return {
    kind: 'pages', name: 'mcp', locked: true,
    document: {
      id: 'mcp', reference: `@mosetta/editor@${editorVersion}/mcp/server`, pattern: '/mcp',
      endpoint: { kind: 'handler', handler: 'mcp' }, settings: {}, children: [],
    },
  };
}

export async function sharedPages(release) {
  return [...await workbenchPages(release), mcpPage(release.editorVersion)];
}
