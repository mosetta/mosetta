// Client-side in-memory ServerActionExecutor for @mosetta/editor/embedded.
// Serves all editor content actions locally in memory with zero network calls, while preserving
// Mosetta's real draft -> revision -> publish lifecycle and notifying the host on Publish.
import type {
  ICatalogEntry,
  IContentMutationTarget,
  IDistributionEntry,
  IPageDoc,
} from '@mosetta/content';
import { ServerActionExecutor } from '@mosetta/server-action/core';
import type { IExecuteServerActionOptions, IServerActionResult } from '@mosetta/server-action/core';

interface IStoredDraft {
  readonly draftId: string;
  readonly basedOn: number;
  seq: number;
  updatedAt: string;
  doc: IPageDoc;
}

export interface IInMemoryBackendOptions {
  readonly pageName?: string;
  readonly initialDoc: IPageDoc;
  readonly catalog: readonly ICatalogEntry[];
  readonly distributions: readonly IDistributionEntry[];
  readonly onPublish?: (doc: IPageDoc, rev: number) => void;
}

function cloneDoc<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function draftIdOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length ? value : fallback;
}

function defaultTarget(name: string): IContentMutationTarget {
  return { resourceId: `demo:${name}`, incarnation: 'demo-incarnation-1', accessVersion: 1 };
}

export class InMemoryEditorBackend extends ServerActionExecutor {
  readonly pageName: string;

  readonly initialDraftId = 'demo-draft-1';

  private liveRev = 1;

  private liveDoc: IPageDoc;

  private readonly versions = new Map<number, { readonly createdAt: string; readonly title: string; readonly doc: IPageDoc }>();

  private readonly drafts = new Map<string, IStoredDraft>();

  private readonly catalog: readonly ICatalogEntry[];

  private readonly distributions: readonly IDistributionEntry[];

  private readonly onPublish?: (doc: IPageDoc, rev: number) => void;

  private nextDraftIndex = 2;

  constructor(options: IInMemoryBackendOptions) {
    super();
    this.pageName = options.pageName ?? 'home';
    this.catalog = options.catalog;
    this.distributions = options.distributions;
    this.onPublish = options.onPublish;
    this.liveDoc = cloneDoc(options.initialDoc);
    this.seedInitial(options.initialDoc);
  }

  private seedInitial(doc: IPageDoc): void {
    const now = new Date().toISOString();
    this.liveRev = 1;
    this.liveDoc = cloneDoc(doc);
    this.versions.clear();
    this.versions.set(1, { createdAt: now, title: 'Initial live landing', doc: cloneDoc(doc) });
    this.drafts.clear();
    this.drafts.set(this.initialDraftId, {
      draftId: this.initialDraftId,
      basedOn: 1,
      seq: 1,
      updatedAt: now,
      doc: cloneDoc(doc),
    });
  }

  /** Reset live revision and working draft back to the original document. */
  reset(doc: IPageDoc): void {
    this.seedInitial(doc);
  }

  /** Current live document snapshot. */
  getLiveDoc(): IPageDoc {
    return cloneDoc(this.liveDoc);
  }

  executeServerAction = <TOutput>(
    options: IExecuteServerActionOptions,
  ): Promise<IServerActionResult<TOutput>> => {
    const { request, requestHash } = options;
    const output = this.dispatch(request.actionName, (request.input ?? {}) as Record<string, unknown>);
    return Promise.resolve({ requestHash, output: output as TOutput });
  };

  private dispatch(actionName: string, input: Record<string, unknown>): unknown {
    switch (actionName) {
      case 'listComponents':
        return { ok: true, components: this.catalog, distributions: this.distributions, prefabs: [] };
      case 'listPages':
        return { ok: true, pages: [this.pageSummary()] };
      case 'loadPage':
        return this.handleLoadPage(input);
      case 'loadPageDraft':
        return this.handleLoadDraft(input);
      case 'createPageDraft':
        return this.handleCreateDraft(input);
      case 'savePageDraft':
        return this.handleSaveDraft(input);
      case 'publishPage':
        return this.handlePublish(input);
      case 'discardPageDraft':
        return this.handleDiscardDraft(input);
      case 'forkPageDraft':
        return this.handleForkDraft(input);
      case 'projectConfig':
        return { ok: true, config: {} };
      case 'publishedPrefabs':
        return { ok: true, namespace: null, prefabs: [] };
      case 'prefabTrees':
        return { ok: true, prefabs: [] };
      case 'paletteDrafts':
        return { ok: true, palettes: [] };
      case 'paletteRoles':
        return { ok: true, palettes: [] };
      case 'refreshLiveSite':
        return { ok: true, refreshed: true };
      default:
        return { ok: true };
    }
  }

  private pageSummary() {
    const versions: Record<string, { status: 'published' | 'archived'; createdAt: string; title: string }> = {};
    for (const [rev, entry] of this.versions) {
      versions[String(rev)] = {
        status: rev === this.liveRev ? 'published' : 'archived',
        createdAt: entry.createdAt,
        title: entry.title,
      };
    }
    const drafts = [...this.drafts.values()].map((d) => ({
      draftId: d.draftId,
      basedOn: d.basedOn,
      createdAt: d.updatedAt,
      updatedAt: d.updatedAt,
      seq: d.seq,
      pattern: (d.doc as { pattern?: string }).pattern ?? '/',
    }));
    return {
      name: this.pageName,
      target: defaultTarget(this.pageName),
      meta: { name: this.pageName, live: this.liveRev, versions },
      drafts,
      livePattern: (this.liveDoc as { pattern?: string }).pattern ?? '/',
    };
  }

  private handleLoadPage(input: Record<string, unknown>) {
    const rev = typeof input.rev === 'number' ? input.rev : this.liveRev;
    const entry = this.versions.get(rev) ?? this.versions.get(this.liveRev)!;
    return {
      ok: true,
      page: { rev, doc: cloneDoc(entry.doc), meta: this.pageSummary().meta },
      target: defaultTarget(this.pageName),
    };
  }

  private handleLoadDraft(input: Record<string, unknown>) {
    const draftId = draftIdOf(input.draftId, this.initialDraftId);
    const found = this.drafts.get(draftId) ?? this.drafts.values().next().value;
    if (!found) return { ok: false, code: 'NO_DRAFT', message: 'Draft not found' };
    return {
      ok: true,
      draft: {
        draftId: found.draftId,
        basedOn: found.basedOn,
        seq: found.seq,
        doc: cloneDoc(found.doc),
        updatedAt: found.updatedAt,
      },
      target: defaultTarget(this.pageName),
    };
  }

  private handleCreateDraft(input: Record<string, unknown>) {
    const fromRev = typeof input.fromRev === 'number' ? input.fromRev : this.liveRev;
    const base = this.versions.get(fromRev)?.doc ?? this.liveDoc;
    const draftId = `demo-draft-${this.nextDraftIndex++}`;
    this.drafts.set(draftId, {
      draftId,
      basedOn: fromRev,
      seq: 1,
      updatedAt: new Date().toISOString(),
      doc: cloneDoc(base),
    });
    return { ok: true, draftId, target: defaultTarget(this.pageName) };
  }

  private handleSaveDraft(input: Record<string, unknown>) {
    const draftId = draftIdOf(input.draftId, this.initialDraftId);
    const page = input.page as IPageDoc | undefined;
    if (!page) return { ok: false, code: 'INVALID_INPUT', message: 'Missing page document' };
    const existing = this.drafts.get(draftId);
    const nextSeq = (existing?.seq ?? 0) + 1;
    this.drafts.set(draftId, {
      draftId,
      basedOn: existing?.basedOn ?? this.liveRev,
      seq: nextSeq,
      updatedAt: new Date().toISOString(),
      doc: cloneDoc(page),
    });
    return { ok: true, warnings: [] };
  }

  private handleForkDraft(input: Record<string, unknown>) {
    const page = (input.page as IPageDoc | undefined) ?? this.liveDoc;
    const draftId = `demo-draft-${this.nextDraftIndex++}`;
    this.drafts.set(draftId, {
      draftId,
      basedOn: this.liveRev,
      seq: 1,
      updatedAt: new Date().toISOString(),
      doc: cloneDoc(page),
    });
    return { ok: true, draftId, target: defaultTarget(this.pageName) };
  }

  private handleDiscardDraft(input: Record<string, unknown>) {
    const draftId = draftIdOf(input.draftId, '');
    this.drafts.delete(draftId);
    return { ok: true };
  }

  private handlePublish(input: Record<string, unknown>) {
    const draftId = draftIdOf(input.draftId, this.initialDraftId);
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, code: 'NO_DRAFT', message: 'Draft not found' };
    const nextRev = this.liveRev + 1;
    const published = cloneDoc(draft.doc);
    this.liveRev = nextRev;
    this.liveDoc = published;
    this.versions.set(nextRev, {
      createdAt: new Date().toISOString(),
      title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : `Revision ${nextRev}`,
      doc: cloneDoc(published),
    });
    // Keep a fresh working draft ready right away so the user can continue editing immediately
    this.drafts.set(draftId, {
      draftId,
      basedOn: nextRev,
      seq: draft.seq + 1,
      updatedAt: new Date().toISOString(),
      doc: cloneDoc(published),
    });
    this.onPublish?.(cloneDoc(published), nextRev);
    return { ok: true, live: nextRev };
  }
}
