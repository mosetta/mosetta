import { ScaffoldNames } from './validation';

const EDITOR_PAGE_ID_RE = /^_ns_mosetta-editor_t_component_n_page_v_([0-9]+[._][0-9]+[._][0-9]+)$/;

export interface IScaffoldWorkbenchOptions {
  readonly editorVersion?: string;
  readonly locked?: boolean;
}

/** Generates the `/workbench` page metadata and blueprint document matching the `@mosetta/editor` contract. */
export class WorkbenchScaffold {
  static editorVersionFromCatalog(entries: readonly { readonly id?: string }[]): string | null {
    for (const entry of entries) {
      if (typeof entry.id !== 'string') continue;
      const match = EDITOR_PAGE_ID_RE.exec(entry.id);
      if (match) {
        return match[1].replace(/_/g, '.');
      }
    }
    return null;
  }

  buildPageDocument(editorVersion: string): Record<string, unknown> {
    const version = ScaffoldNames.normalizeVersion(editorVersion);
    return {
      id: 'workbench',
      reference: ScaffoldNames.formatTileReference({
        brand: 'mosetta-editor',
        type: 'component',
        name: 'page',
        version,
      }),
      pattern: '/workbench/{...rest}',
      fallback: ScaffoldNames.formatTileReference({
        brand: 'mosetta-editor',
        type: 'component',
        name: 'hostFallback',
        version,
      }),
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
          reference: ScaffoldNames.formatTileReference({
            brand: 'mosetta-editor',
            type: 'prefab',
            name: 'workbench',
            version: 'live',
          }),
          children: [
            {
              id: 'workbench-home',
              reference: ScaffoldNames.formatTileReference({
                brand: 'mosetta-editor',
                type: 'component',
                name: 'workbenchHome',
                version,
              }),
              children: [],
            },
          ],
        },
      ],
    };
  }

  buildPageMeta(locked = true): Record<string, unknown> {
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

  generate(options?: IScaffoldWorkbenchOptions): Map<string, string> {
    const editorVersion = options?.editorVersion ?? '0.0.1';
    const locked = options?.locked ?? true;
    const files = new Map<string, string>();
    files.set('pages/workbench/page.json', `${JSON.stringify(this.buildPageMeta(locked), null, 2)}\n`);
    files.set('pages/workbench/versions/1.json', `${JSON.stringify(this.buildPageDocument(editorVersion), null, 2)}\n`);
    return files;
  }
}

const defaultWorkbenchScaffold = new WorkbenchScaffold();

/** @deprecated Use `new WorkbenchScaffold().buildPageDocument(...)` instead. */
export function workbenchPageDocument(editorVersion: string): Record<string, unknown> {
  return defaultWorkbenchScaffold.buildPageDocument(editorVersion);
}

/** @deprecated Use `new WorkbenchScaffold().buildPageMeta(...)` instead. */
export function workbenchPageMeta(locked = true): Record<string, unknown> {
  return defaultWorkbenchScaffold.buildPageMeta(locked);
}

/** @deprecated Use `new WorkbenchScaffold().generate(...)` instead. */
export function scaffoldWorkbench(options?: IScaffoldWorkbenchOptions): Map<string, string> {
  return defaultWorkbenchScaffold.generate(options);
}

/** @deprecated Use `WorkbenchScaffold.editorVersionFromCatalog(...)` instead. */
export function editorVersionFromCatalog(entries: readonly { readonly id?: string }[]): string | null {
  return WorkbenchScaffold.editorVersionFromCatalog(entries);
}
