// Shared helpers and domain utilities for the editor's MCP content tools.
import { ContentError, ContentRepository, IBlueprintNodeDoc, IPageDoc, pageReferences } from '@mosetta/content';
import type { TContentKind } from '@mosetta/content';
import { PREFAB_CANVAS_PATTERN, unitOf } from '@mosetta/content/units';
import { compareVersions } from '@mosetta/content/versions';
import { formatTileId, isValidPackageName, parseBlueprintRef } from '@mosetta/runtime/naming';
import { ServerActionToken } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import { CatalogService, editedFormOf } from './contentBase';

export type TKindArg = { kind?: TContentKind };
export type TToolArgs = Record<string, unknown>;

export interface IHostDoorResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly said: Record<string, unknown> | null;
}

export interface IDocumentReadOptions {
  readonly content: ContentRepository;
  readonly kind: TContentKind;
  readonly name: string;
  readonly draftId?: string;
  readonly rev?: number;
}

export interface IDocumentReadResult {
  readonly page: IPageDoc;
  readonly about: Record<string, unknown>;
}

/** Shared static utilities for MCP content tool actions. */
export class ContentToolsSupport {
  static readonly KIND_WORDS = 'pages (default) or prefabs — the site\'s reusable parts';

  /** where the host makes a preview link — its own route, the canvas's share button's too */
  static readonly PREVIEW_SHARE_PATH = '/__mosetta__/preview/share';

  /** the most an image copied in from an address may weigh */
  static readonly COPIED_MEDIA_MAX = 20 * 1024 * 1024;

  /** how long a shared preview works at most: a week */
  static readonly SHARE_HOURS_MAX = 168;

  private static readonly ISSUES_SHOWN = 30;

  private static readonly EDITOR_PALETTE = '@mosetta/editor';

  static resolveBlockReference(asked: string, entries: readonly { readonly id: string; readonly reference: { readonly namespace: string; readonly name: string; readonly version: string } }[]): string | undefined {
    const bp = parseBlueprintRef(asked);
    if (bp) return formatTileId(bp);
    let pkgEnd = asked.indexOf('/');
    if (asked.startsWith('@') && pkgEnd > 0) pkgEnd = asked.indexOf('/', pkgEnd + 1);
    if (pkgEnd > 0) {
      const pkg = asked.slice(0, pkgEnd);
      const tile = asked.slice(pkgEnd + 1);
      if (isValidPackageName(pkg) && /^[a-zA-Z0-9][A-Za-z0-9_-]*(?:\/[a-zA-Z0-9][A-Za-z0-9_-]*)*$/.test(tile) && tile.split('/').every((s) => s !== '.' && s !== '..')) {
        return ContentToolsSupport.latestBy(
          entries.filter((e) => e.reference.namespace === pkg && e.reference.name === tile),
          () => 'one',
          (e) => e.reference.version,
        )[0]?.id;
      }
    }
    return asked;
  }

  static token<TIn extends {}, TOut>(actionName: string): ServerActionToken<TIn, TOut> {
    return new ServerActionToken<TIn, TOut>({ actionName, serverModuleName: 'content' });
  }

  /** Strips draft working fields that assistants do not edit directly. */
  static contentOf(doc: object): IPageDoc {
    const {
      seq: _seq,
      createdAt: _createdAt,
      baseRev: _baseRev,
      title: _title,
      history: _history,
      redo: _redo,
      ...content
    } = doc as Record<string, unknown>;
    return content as unknown as IPageDoc;
  }

  /** Calls one of the host's private editor doors through the caller-bound site capability. */
  static async hostDoor(site: ISiteOfCall, path: string, body: unknown): Promise<IHostDoorResponse> {
    const res = await site.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const said = await res.json().catch(() => null) as Record<string, unknown> | null;
    return { ok: res.ok, status: res.status, said };
  }

  /** Formats a host door refusal into a single readable line. */
  static doorRefusal(status: number, said: Record<string, unknown> | null): string {
    const error = said?.error as { code?: unknown; message?: unknown } | undefined;
    if (typeof error?.message === 'string') return `the host answered ${status}: ${error.message}`;
    if (typeof error?.code === 'string') return `the host answered ${status}: ${error.code}`;
    return `the host answered ${status}`;
  }

  static previewTokenOf(kind: TContentKind, name: string, draft: string): string {
    return kind === 'prefabs' ? `prefab.${name}.${draft}` : `${name}.${draft}`;
  }

  static previewPathOf(kind: TContentKind, pattern: unknown): string {
    return kind === 'prefabs' ? PREFAB_CANVAS_PATTERN : typeof pattern === 'string' ? pattern : '/';
  }

  /** Keeps the highest semver entry for each computed key. */
  static latestBy<T>(entries: readonly T[], keyOf: (entry: T) => string, versionOf: (entry: T) => string): T[] {
    const latest = new Map<string, T>();
    for (const entry of entries) {
      const held = latest.get(keyOf(entry));
      if (!held || compareVersions(versionOf(entry), versionOf(held)) > 0) latest.set(keyOf(entry), entry);
    }
    return [...latest.values()];
  }

  /** Loads a page or prefab draft or revision in its edited form alongside metadata. */
  static async documentOf({ content, kind, name, draftId, rev }: IDocumentReadOptions): Promise<IDocumentReadResult> {
    if (draftId) {
      const { doc } = await content.loadDraft<object>(kind, name, draftId);
      const edited = editedFormOf(kind, doc);
      return { page: ContentToolsSupport.contentOf(edited), about: { name, kind, draftId, seq: (edited as { seq?: number }).seq ?? 1 } };
    }
    const loaded = await content.load<object>(kind, name, rev);
    return {
      page: ContentToolsSupport.contentOf(editedFormOf(kind, loaded.doc)),
      about: { name, kind, rev: loaded.rev, live: loaded.meta.live === loaded.rev },
    };
  }

  /** Resolves the default page root reference for a new page or prefab. */
  static async pageRootOf(catalog: CatalogService): Promise<string> {
    const roots = ContentToolsSupport.latestBy(
      (await catalog.entries()).filter((c) => (c as { isRoot?: boolean }).isRoot),
      (c) => `${c.reference.namespace}/${c.reference.name}`,
      (c) => c.reference.version,
    );
    const root = roots.find((c) => c.reference.namespace !== ContentToolsSupport.EDITOR_PALETTE) ?? roots[0];
    if (!root) throw new ContentError('NOT_FOUND', 'the site has no page root to start from — name one (list_blocks: roots)');
    return root.id;
  }

  /** Finds the first nested prefab inside a node tree, if any. */
  static firstPrefabIn(node: IBlueprintNodeDoc): IBlueprintNodeDoc | null {
    for (const child of node.children ?? []) {
      if (unitOf(child.reference)) return child;
      const inner = ContentToolsSupport.firstPrefabIn(child);
      if (inner) return inner;
    }
    return null;
  }

  /** Reports settings validation issues newly introduced by a write. */
  static async newSettingsIssues(catalog: CatalogService, before: IPageDoc | null, after: IPageDoc): Promise<{ settingsIssues?: string[] }> {
    const refs = [...new Set([...pageReferences(after), ...(before ? pageReferences(before) : [])])];
    const schemaOf = blockSchemas(await catalog.componentSettings(refs));
    const lines = (page: IPageDoc): string[] => treeSettingsIssues(page, schemaOf).map(settingsIssueLine);
    const known = new Set(before ? lines(before) : []);
    const fresh = lines(after).filter((issue) => !known.has(issue));
    if (!fresh.length) return {};
    const limit = ContentToolsSupport.ISSUES_SHOWN;
    return { settingsIssues: fresh.length > limit ? [...fresh.slice(0, limit), `… and ${fresh.length - limit} more`] : fresh };
  }

  /** Reads a response body up to a hard byte ceiling so unbounded downloads cannot OOM the isolate. */
  static async bytesUpTo(res: Response, max: number): Promise<ArrayBuffer> {
    const reader = res.body?.getReader();
    if (!reader) return new ArrayBuffer(0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new ContentError('TOO_LARGE', 'the file is more than 20 MB; use media_upload_url');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return bytes.buffer;
  }
}
