import { formatBlueprintRef, formatPrefabRef, parseTileId } from '@mosetta/core/naming';
import { RELEASE_VERSION_RE } from './validation';

export interface IScaffoldWorkbenchOptions {
  readonly editorVersion?: string;
  readonly locked?: boolean;
}

export interface IScaffoldWorkbenchPage {
  readonly kind: 'pages';
  readonly name: 'workbench';
  readonly locked: boolean;
  readonly document: Record<string, unknown>;
}

/** Generates the `/workbench` page metadata and blueprint document matching the `@mosetta/editor` contract. */
export class WorkbenchScaffold {
  static editorVersionFromCatalog(entries: readonly { readonly id?: string }[]): string | null {
    for (const entry of entries) {
      if (typeof entry.id !== 'string') continue;
      const parsed = parseTileId(entry.id);
      if (
        parsed
        && parsed.pkg === '@mosetta/editor'
        && parsed.tile === 'page'
        && parsed.facet === 'component'
        && RELEASE_VERSION_RE.test(parsed.version)
      ) {
        return parsed.version;
      }
    }
    return null;
  }

  buildPageDocument(editorVersion: string): Record<string, unknown> {
    return {
      id: 'workbench',
      reference: formatBlueprintRef({
        pkg: '@mosetta/editor',
        tile: 'page',
        version: editorVersion,
      }),
      pattern: '/workbench/{...rest}',
      fallback: formatBlueprintRef({
        pkg: '@mosetta/editor',
        tile: 'hostFallback',
        version: editorVersion,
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
          reference: formatPrefabRef('@mosetta/editor', 'workbench'),
          children: [
            {
              id: 'workbench-home',
              reference: formatBlueprintRef({
                pkg: '@mosetta/editor',
                tile: 'workbenchHome',
                version: editorVersion,
              }),
              children: [],
            },
          ],
        },
      ],
    };
  }

  buildPageDeclaration(editorVersion: string, locked = true): IScaffoldWorkbenchPage {
    return { kind: 'pages', name: 'workbench', locked, document: this.buildPageDocument(editorVersion) };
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
    const page = this.buildPageDeclaration(editorVersion, options?.locked);
    const files = new Map<string, string>();
    files.set('pages/workbench/page.json', `${JSON.stringify(this.buildPageMeta(page.locked), null, 2)}\n`);
    files.set('pages/workbench/versions/1.json', `${JSON.stringify(page.document, null, 2)}\n`);
    return files;
  }
}
