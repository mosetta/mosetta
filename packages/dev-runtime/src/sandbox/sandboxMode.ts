// Determines whether `mosetta dev` starts in offline palette sandbox mode.
import fs from 'node:fs';
import path from 'node:path';
import { parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { DEV_ARCHIVE_DIR, DEV_ARCHIVE_METADATA_FILE } from '../devArchiveImport';

export interface IResolveDevSandboxOptions {
  readonly root: string;
  readonly contentRoot?: string;
  readonly requested?: 'auto' | boolean;
  readonly site?: string;
  readonly files?: ReadonlyMap<string, Uint8Array | string>;
}

function hasLinkedRemoteSite(root: string): boolean {
  const publishPath = path.join(root, '.mosetta', 'publish.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(publishPath, 'utf8')) as {
      readonly targets?: Record<string, { readonly project?: unknown; readonly site?: unknown }>;
    };
    const targets = parsed?.targets;
    if (!targets || typeof targets !== 'object') return false;
    return Object.values(targets).some(
      (entry) => (typeof entry?.project === 'string' && entry.project.trim().length > 0)
        || (typeof entry?.site === 'string' && entry.site.trim().length > 0),
    );
  } catch {
    // fallback: absent or malformed publish.json means the project is not linked.
    return false;
  }
}

function hasExplicitEditorPackage(root: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      readonly name?: unknown;
      readonly dependencies?: Record<string, unknown>;
      readonly devDependencies?: Record<string, unknown>;
    };
    if (pkg.name === '@mosetta/editor') return true;
    return Boolean(pkg.dependencies?.['@mosetta/editor'] || pkg.devDependencies?.['@mosetta/editor']);
  } catch {
    // fallback: unreadable package.json does not declare @mosetta/editor.
    return false;
  }
}

function hasEditorInBuildFiles(files: ReadonlyMap<string, Uint8Array | string> | undefined): boolean {
  if (!files) return false;
  const raw = files.get(`public/${STORE_INDEX_KEY}`) ?? files.get(`current/public/${STORE_INDEX_KEY}`);
  if (raw === undefined) return false;
  try {
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    const parsed = parseStoreIndex(JSON.parse(text));
    return Boolean(parsed?.palettes['@mosetta/editor']);
  } catch {
    // fallback: malformed index.json does not advertise @mosetta/editor.
    return false;
  }
}

function hasLocalArchive(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.mosetta', 'content-profile', 'state', DEV_ARCHIVE_DIR, DEV_ARCHIVE_METADATA_FILE));
}

function hasOwnWorkbenchPage(root: string, contentRoot?: string): boolean {
  if (fs.existsSync(path.join(root, 'pages', 'workbench', 'page.json'))) return true;
  if (contentRoot && contentRoot !== root && fs.existsSync(path.join(contentRoot, 'pages', 'workbench', 'page.json'))) {
    return true;
  }
  return false;
}

/**
 * Decides whether `mosetta dev` should serve the offline palette sandbox at `/`.
 * Explicit `--sandbox` forces sandbox mode; explicit `false`, a linked remote site, an imported
 * local site archive, an explicit `@mosetta/editor` dependency, or a local `pages/workbench/page.json`
 * preserves full site/workbench mode.
 */
export function resolveDevSandboxMode(options: IResolveDevSandboxOptions): boolean {
  if (options.requested === true) return true;
  if (options.requested === false) return false;
  if (typeof options.site === 'string' && options.site.trim().length > 0) return false;
  if (hasLinkedRemoteSite(options.root)) return false;
  const contentDir = options.contentRoot ?? options.root;
  if (hasLocalArchive(contentDir) || hasLocalArchive(options.root)) return false;
  if (hasExplicitEditorPackage(options.root) || hasEditorInBuildFiles(options.files)) return false;
  if (hasOwnWorkbenchPage(options.root, options.contentRoot)) return false;
  return true;
}
