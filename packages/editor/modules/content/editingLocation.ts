// The OPEN CANVASES in the address bar: `?canvas=<tabId>__<page>__<draftId>~…` — a published
// revision opened read-only is `r.<rev>` in place of the draft id, a prefab's entry names it
// `prefab.<name>` — so a reload brings the same documents back into the same canvas tabs. The
// dock's own arrangement parameter restores the TABS (ordinals included — the ids here key on
// them); this restores their CONTENT: each entry's session is keyed by the tab id before any
// canvas mounts, the document is loaded into it, and the mounting canvas simply picks its session
// up. When everything is back, the FRONT canvas holds the focus and the selection anchor — a
// canvas restored behind it must not pull the tree over to itself. A workbench service like the
// autosave: armed by whoever touches the session first, owned by no panel, real workbench only.
import { DiContainer, SingleDiToken } from '@mosetta/di';
import {
  ContentKind,
  DEFAULT_EDITING_SESSION_KEY,
  EditingSessionHub,
  editingSessionHubOf,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
} from '@mosetta/content';
import { DockLayout, DOCK_LAYOUT_TOKEN } from '@mosetta/ui';
import { ensureQueryParams, QueryParams } from '@mosetta/runtime/dom';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import { fullServerModuleId } from '@mosetta/server-action/core';
import {
  ensureServerActionClient,
  IServerDataHandle,
  SERVER_DATA_MANAGER,
} from '@mosetta/server-action/client';
import type { IModuleReference } from '@mosetta/core';
import { ContentActionResult, loadPageDraftToken, loadPageToken } from './contentCommon';
import { siblingReference } from './moduleSiblings';

export const CANVAS_QUERY_PARAM = 'canvas';
const ENTRY_SEPARATOR = '~';
const FIELD_SEPARATOR = '__';
const PREFAB_ENTRY_PREFIX = 'prefab.';
/** a revision in the draft's place: `r.3` — a draft id never holds a dot */
const REVISION_RE = /^r\.([1-9]\d{0,8})$/;

export interface IOpenCanvas {
  readonly tabId: string;
  /** a page's name, or a prefab's with `kind: 'prefabs'` */
  readonly page: string;
  /** the draft being edited — or, instead of it, the revision being inspected */
  readonly draftId?: string;
  readonly revision?: number;
  readonly kind?: ContentKind;
}

/** `tab__page__draft~…`, or null when nothing is open (the parameter leaves the address) */
export function serializeOpenCanvases(entries: readonly IOpenCanvas[]): string | null {
  if (entries.length === 0) return null;
  return entries
    .map((entry) => [
      entry.tabId,
      entry.kind === 'prefabs' ? `${PREFAB_ENTRY_PREFIX}${entry.page}` : entry.page,
      entry.revision !== undefined ? `r.${entry.revision}` : entry.draftId,
    ].join(FIELD_SEPARATOR))
    .join(ENTRY_SEPARATOR);
}

/** tolerant of hand-mangled addresses: a malformed entry is dropped, the rest survive */
export function parseOpenCanvases(value: string | null): IOpenCanvas[] {
  if (!value) return [];
  return value.split(ENTRY_SEPARATOR).flatMap((entry): IOpenCanvas[] => {
    const [tabId, named, held, ...rest] = entry.split(FIELD_SEPARATOR);
    if (!tabId || !named || !held || rest.length !== 0) return [];
    const prefab = named.startsWith(PREFAB_ENTRY_PREFIX);
    const page = prefab ? named.slice(PREFAB_ENTRY_PREFIX.length) : named;
    if (!page) return [];
    const revision = REVISION_RE.exec(held);
    // a draft id never holds a dot: `r.0`, `r.x` are neither
    if (!revision && held.includes('.')) return [];
    return [{
      tabId,
      page,
      ...(revision ? { revision: Number(revision[1]) } : { draftId: held }),
      ...(prefab ? { kind: 'prefabs' as const } : {}),
    }];
  });
}

type TDraftInput = { name: string; draftId: string; kind?: ContentKind };
type TDraftOutput = ContentActionResult<{ draft: ILoadedDraft<IPageDoc> }>;
type TRevisionInput = { name: string; rev: number; kind?: ContentKind };
type TRevisionOutput = ContentActionResult<{ page: ILoadedContent<IPageDoc> }>;

export class EditingLocation {
  /** one address write per burst: session and layout signals fire before canvas metas settle */
  private pending: ReturnType<typeof setTimeout> | null = null;

  /** restore loads still in the air — recording now would erase the very entries being restored */
  private restoring = 0;

  /** the canvas that holds the focus once the restore is done */
  private front: string | null = null;

  constructor(
    private readonly di: DiContainer,
    private readonly hub: EditingSessionHub,
    private readonly query: QueryParams,
    private readonly reference: IModuleReference,
  ) {
    this.hub.active.subscribe(this.recordSoon);
    this.layout()?.onDidChange(this.recordSoon);
    this.restore();
  }

  private layout(): DockLayout | null {
    return this.di.hasByToken(DOCK_LAYOUT_TOKEN) ? this.di.getByToken(DOCK_LAYOUT_TOKEN) : null;
  }

  private readonly recordSoon = (): void => {
    if (this.pending !== null) clearTimeout(this.pending);
    // a macrotask later: the canvas reports its draft into the tab meta in an EFFECT, which runs
    // after the very render this notification announced — recording immediately would read the
    // world one step behind
    this.pending = setTimeout(this.record, 0);
  };

  private readonly record = (): void => {
    this.pending = null;
    if (this.restoring > 0) return;
    const layout = this.layout();
    if (!layout) return;
    const tabs = layout.tabs();
    // a session whose tab is GONE belongs to a closed canvas: it retires from the hub, and the
    // tree/settings fall back to a remaining canvas (or to their placeholders). This lives here
    // because layout awareness lives here — the canvas component cannot tell a closed tab from a
    // merely deactivated one (dockview unmounts both). The default key is no tab and never dies.
    const open = new Set(tabs.map((tab) => tab.id));
    for (const key of this.hub.keys()) {
      if (key !== DEFAULT_EDITING_SESSION_KEY && !open.has(key)) this.hub.retire(key);
    }
    // truth comes from the HUB, not from tab metas: dockview unmounts inactive tabs, and an
    // unmounted canvas reports nothing — while its session (keyed by the tab id) knows its
    // document whether the canvas is on screen or not
    const entries = tabs.flatMap<IOpenCanvas>((tab) => {
      const state = this.hub.peek(tab.id)?.snapshot();
      if (!state?.pageName) return [];
      const kind = state.kind === 'prefabs' ? { kind: state.kind } : {};
      if (state.draftId !== null) return [{ tabId: tab.id, page: state.pageName, draftId: state.draftId, ...kind }];
      if (state.revision !== null) return [{ tabId: tab.id, page: state.pageName, revision: state.revision, ...kind }];
      return [];
    });
    this.query.set(CANVAS_QUERY_PARAM, serializeOpenCanvases(entries));
  };

  private handleOf<TIn, TOut>(token: typeof loadPageDraftToken | typeof loadPageToken): IServerDataHandle<TOut, TIn> {
    return this.di.getByToken(SERVER_DATA_MANAGER).createManual<TIn, TOut>({
      fullId: fullServerModuleId({
        namespace: this.reference.namespace,
        version: this.reference.version,
        name: token.serverModuleName ?? this.reference.name,
      }),
      actionName: token.actionName,
      invalidates: token.invalidates ?? [],
    });
  }

  /** one load in the air: when the last one lands, the front canvas takes the focus back */
  private settleOne = (): void => {
    this.restoring -= 1;
    if (this.restoring === 0 && this.front) this.hub.focus(this.front);
    this.recordSoon();
  };

  /**
   * The address speaks first: every entry gets its tab (the restored one when it survived, a fresh
   * canvas tab otherwise), its session keyed BEFORE any canvas mounts, and its document loaded into
   * that session. A document that is gone from the store simply stays closed — the next record()
   * rewrites the address to the truth.
   */
  private restore(): void {
    const layout = this.layout();
    if (!layout) return;
    const entries = parseOpenCanvases(this.query.get(CANVAS_QUERY_PARAM));
    if (entries.length === 0) return;
    ensureServerActionClient(this.di);
    const canvasReference = siblingReference(this.reference, 'canvas');
    let firstTab: string | null = null;
    // ids this restore has already given out: a fresh canvas takes the lowest free ordinal,
    // which may be exactly a LATER entry's tab id — without the guard that entry would adopt
    // the freshly created tab and two documents would fight over one session
    const claimed = new Set<string>();
    for (const entry of entries) {
      const found = !claimed.has(entry.tabId) && layout.tabs().some((tab) => tab.id === entry.tabId);
      const tabId: string | null = found
        ? entry.tabId
        : layout.openComponent({ reference: canvasReference, title: 'Canvas' }, { fresh: true, beside: firstTab ?? undefined });
      if (!tabId) continue;
      claimed.add(tabId);
      firstTab ??= tabId;
      // an INACTIVE restored tab never mounts its canvas, so nothing would name it — the entry
      // knows what the tab holds; the mounting canvas refines the title to the same words
      const named = entry.kind === 'prefabs' ? `prefab ${entry.page}` : entry.page;
      layout.rename(tabId, `Canvas · ${named}${entry.revision !== undefined ? ` · r${entry.revision}` : ''}`);
      const session = this.hub.sessionFor(tabId);
      const held = session.snapshot();
      if (entry.draftId !== undefined ? held.draftId === entry.draftId : held.pageName === entry.page && held.revision === entry.revision) continue;
      this.restoring += 1;
      let settled = false;
      if (entry.revision !== undefined) {
        const handle = this.handleOf<TRevisionInput, TRevisionOutput>(loadPageToken);
        handle.subscribe(() => {
          const data = handle.snapshot();
          if (data.isLoading() || settled) return;
          settled = true;
          if (data.isSuccess() && data.serverData.ok) {
            const { page } = data.serverData;
            session.openRevision(page.name, page.rev, page.doc, entry.kind);
          }
          this.settleOne();
        });
        handle.snapshot().start!({ name: entry.page, rev: entry.revision, kind: entry.kind });
      } else {
        const handle = this.handleOf<TDraftInput, TDraftOutput>(loadPageDraftToken);
        handle.subscribe(() => {
          const data = handle.snapshot();
          if (data.isLoading() || settled) return;
          settled = true;
          if (data.isSuccess() && data.serverData.ok) {
            const { draft } = data.serverData;
            session.openPage(draft.name, draft.id, draft.doc, entry.kind);
          }
          this.settleOne();
        });
        handle.snapshot().start!({ name: entry.page, draftId: entry.draftId!, kind: entry.kind });
      }
    }
    // the focus goes to the canvas its group shows — the one the address left in front — or,
    // with none of them in front (all freshly created), the first
    const shown = layout.tabs().find((tab) => claimed.has(tab.id) && tab.front)?.id ?? firstTab;
    if (shown) {
      this.front = shown;
      layout.activate(shown);
      this.hub.focus(shown);
    }
  }
}

export const EDITING_LOCATION_TOKEN = new SingleDiToken<EditingLocation>('EDITING_LOCATION_TOKEN');

/** armed like the autosave: by whoever touches the session first, in the real workbench only */
export function ensureEditingLocation(di: DiContainer, reference: IModuleReference): void {
  if (typeof window === 'undefined') return;
  if (di.hasByToken(EDITING_LOCATION_TOKEN)) return;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return;
  const hub = editingSessionHubOf(di);
  const query = ensureQueryParams(di);
  if (!hub || !query) return;
  di.registerValueOfToken(EDITING_LOCATION_TOKEN, new EditingLocation(di, hub, query, reference));
}
