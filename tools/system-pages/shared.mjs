import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../..', import.meta.url));

async function dependencyJson(app, name) {
  const read = (root) => readFile(join(root, 'node_modules', '@mosetta', name), 'utf8');
  return JSON.parse(await read(app).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return read(workspace);
  }));
}

export async function sharedVersions(app = workspace) {
  const [editor, ui] = await Promise.all([
    dependencyJson(app, 'editor/site-pages.json'),
    dependencyJson(app, 'ui-kit-react/package.json'),
  ]);
  if (editor.format !== 1 || editor.palette !== '@mosetta/editor' || !Array.isArray(editor.entries)
    || !editor.entries.some(({ name }) => name === 'workbench')) throw new Error('Missing editor Workbench declaration');
  const workbench = editor.entries.map((entry) => {
    if (entry.kind !== 'pages' || !entry.document.pattern.startsWith('/workbench/')
      || entry.document.reference !== `@mosetta/editor@${editor.version}/page`) throw new Error('Invalid editor Workbench declaration');
    return { ...entry, locked: true };
  });
  return { editorVersion: editor.version, uiVersion: ui.version, workbench };
}

export function sharedPages({ editorVersion, workbench }) {
  return [...workbench, {
    kind: 'pages', name: 'mcp', locked: true,
    document: {
      id: 'mcp', reference: `@mosetta/editor@${editorVersion}/mcp/server`, pattern: '/mcp',
      endpoint: { kind: 'handler', handler: 'mcp' }, settings: {}, children: [],
    },
  }];
}
