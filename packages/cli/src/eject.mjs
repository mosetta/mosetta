/**
 * @doc mosetta eject
 *
 * `mosetta eject workbench [--overwrite]` — materialize the virtual `/workbench` page into
 * `pages/workbench/` with `locked: false` so the project can customize it directly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadScaffold } from './serverPackage.mjs';
import { sectionLog, silentLog } from './log.mjs';

const require = createRequire(import.meta.url);
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_EDITOR_PKG = path.resolve(CLI_ROOT, '..', 'editor', 'package.json');

function readPackageVersion(pkgJsonPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (typeof parsed?.version === 'string') {
      const match = /^(\d+\.\d+\.\d+)/.exec(parsed.version.trim());
      if (match) return match[1];
    }
  } catch { /* fall through to next candidate */ }
  return null;
}

/** Resolve installed `@mosetta/editor` version from project `node_modules`, workspace fallback, or `0.0.1`. */
export function resolveEditorVersion(root) {
  const fromProject = readPackageVersion(path.join(root, 'node_modules', '@mosetta', 'editor', 'package.json'));
  if (fromProject) return fromProject;

  try {
    const resolved = require.resolve('@mosetta/editor/package.json', { paths: [root, CLI_ROOT] });
    const fromRequire = readPackageVersion(resolved);
    if (fromRequire) return fromRequire;
  } catch { /* not installed in node_modules */ }

  const fromWorkspace = readPackageVersion(WORKSPACE_EDITOR_PKG);
  if (fromWorkspace) return fromWorkspace;

  return '0.0.1';
}

export async function ejectWorkbench(root, {
  target = 'workbench',
  editorVersion,
  overwrite = false,
  quiet = false,
  log = quiet ? silentLog : sectionLog('eject'),
} = {}) {
  if (target !== 'workbench') {
    throw new Error(`eject: unsupported target "${target ?? ''}" — use: mosetta eject workbench [--overwrite]`);
  }

  const scaffold = await loadScaffold();
  const resolvedVersion = editorVersion ?? resolveEditorVersion(root);
  const files = new scaffold.WorkbenchScaffold().generate({
    editorVersion: resolvedVersion,
    locked: false,
  });
  const result = new scaffold.ScaffoldWriter().write(root, files, { overwrite });

  log(`Ejected editable workbench (editor@${resolvedVersion}, locked: false):\n${result.created.map((f) => `  + ${f}`).join('\n')}`);

  return {
    editorVersion: resolvedVersion,
    locked: false,
    created: result.created,
    absolutePaths: result.absolutePaths,
  };
}
