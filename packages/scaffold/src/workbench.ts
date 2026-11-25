import { formatTileReference, normalizeVersion } from './validation';

const EDITOR_PAGE_ID_RE = /^_ns_mosetta-editor_t_component_n_page_v_([0-9]+[._][0-9]+[._][0-9]+)$/;

export interface IScaffoldWorkbenchOptions {
  readonly editorVersion?: string;
  readonly locked?: boolean;
}

export function workbenchPageDocument(editorVersion: string): Record<string, unknown> {
  const version = normalizeVersion(editorVersion);
  return {
    id: 'workbench',
    reference: formatTileReference('mosetta-editor', 'component', 'page', version),
    pattern: '/workbench/{...rest}',
    fallback: formatTileReference('mosetta-editor', 'component', 'hostFallback', version),
    settings: {
      versions: {
        shared: {
          react: { singleton: true },
          'react-dom': { singleton: true },
          scheduler: { singleton: true },
          '@mosetta/di': { singleton: true },
          '@mosetta/runtime': { singleton: true },
        },
      },
    },
    children: [
      {
        id: 'platform-workbench',
        reference: formatTileReference('mosetta-editor', 'prefab', 'workbench', 'live'),
        children: [
          {
            id: 'workbench-home',
            reference: formatTileReference('mosetta-editor', 'component', 'workbenchHome', version),
            children: [],
          },
        ],
      },
    ],
  };
}

export function workbenchPageMeta(locked = true): Record<string, unknown> {
  return {
    scopeId: 'common',
    accessVersion: 1,
    locked,
    live: 1,
    versions: {
      1: 'published',
    },
  };
}

export function scaffoldWorkbench(options?: IScaffoldWorkbenchOptions): Map<string, string> {
  const editorVersion = options?.editorVersion ?? '0.0.1';
  const locked = options?.locked ?? true;
  const files = new Map<string, string>();
  files.set('pages/workbench/page.json', `${JSON.stringify(workbenchPageMeta(locked), null, 2)}\n`);
  files.set('pages/workbench/versions/1.json', `${JSON.stringify(workbenchPageDocument(editorVersion), null, 2)}\n`);
  return files;
}

export function editorVersionFromCatalog(entries: readonly { readonly id?: string }[]): string | null {
  for (const entry of entries) {
    if (typeof entry.id !== 'string') continue;
    const match = EDITOR_PAGE_ID_RE.exec(entry.id);
    if (match) {
      return match[1].replace(/_/g, '.');
    }
  }
  return null;
}
