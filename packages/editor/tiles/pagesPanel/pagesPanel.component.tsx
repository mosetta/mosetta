/**
 * @ui-surface workbench.pages — Pages and prefabs route tree, drafts, revisions, and search
 * @ui-case workbench.pages.create-and-delete — Create page dialog derives ID from path and delete dialog removes page and all entity files
 * @ui-case workbench.pages.tree-revisions-and-publish — Pages route tree unfolds revisions, duplicates into draft, and publishes with live list refresh
 * @ui-case workbench.pages.search-and-discard [browser] — Search filters routes, 2-click armed confirm discards draft, and cloning published revision opens new draft
 * @ui-case workbench.pages.prefabs-lifecycle [browser] — Create prefab, expose open field, publish v1 and v2, and delete prefab
 */
// Pages and prefabs directory panel (tree view and compact picker) + workbench list router.
import {
  defineComponentSide,
  Link,
  useComponent,
  useDi,
  useIsPreviewMode,
  useRoute,
  useSettings,
} from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { ensureQueryParams } from '@mosetta/runtime/dom';
import { useServerAction } from '@mosetta/react/server-action';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import type { TContentKind } from '@mosetta/content';
import '../content/workbenchScale.css';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import './pagesPanel.css';
import { listPagesToken } from '../content/contentCommon';
import type { IPageListEntry } from '../content/contentCommon';
import { TooltipHost } from '../content/tooltips';
import {
  API_SEGMENT,
  DISTRIBUTIONS_SEGMENT,
  DOMAINS_SEGMENT,
  PEOPLE_SEGMENT,
  ROLES_SEGMENT,
  SCOPES_SEGMENT,
  SECRETS_SEGMENT,
  WorkbenchAddress,
} from '../workbench/workbenchAddress';
import { DistributionsView } from '../content/distributions';
import { ApiView } from '../content/apiView';
import { ScopesView } from '../content/scopesView';
import { SecretsView } from '../content/secretsView';
import { DomainsView } from '../domains/domainsView';
import { PeopleView } from '../workbenchHome/peopleView';
import { RolesView } from '../workbenchHome/rolesView';
import { useSelectedScope } from '../workbench/selectedScope';
import { PagesSearch } from './pagesSearch';
import { RouteTreeBuilder } from './routeTree';
import {
  LISTING_WAIT_MS,
  PAGE_WORDS,
  PAGES_SEARCH_PARAM,
  PagesPanelModel,
  PREFAB_WORDS,
} from './pagesPanelModel';
import type { IEntityWords, IPagesPanelSettings, IPanelBusy } from './pagesPanelModel';
import { useDocOpener } from './pagesPanelOpener';
import { CreateModal } from './pagesPanelCreateModal';
import { EntityListBody, PanelToolbar } from './pagesPanelList';
import { PagesPanelPreview } from './pagesPanelPreview';

export { PAGES_SEARCH_PARAM };

function usePanelFreeze(listing: unknown): { busyPanel: IPanelBusy; frozen: boolean } {
  const [actionsInFlight, setActionsInFlight] = useState(0);
  const [awaitingListing, setAwaitingListing] = useState(false);

  useEffect(() => setAwaitingListing(false), [listing]);
  useEffect(() => {
    if (!awaitingListing) return undefined;
    const timer = setTimeout(() => setAwaitingListing(false), LISTING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [awaitingListing]);

  const busyPanel = useMemo<IPanelBusy>(() => ({
    begin: () => setActionsInFlight((n) => n + 1),
    end: (changed) => {
      setActionsInFlight((n) => Math.max(0, n - 1));
      if (changed) setAwaitingListing(true);
    },
  }), []);

  return { busyPanel, frozen: actionsInFlight > 0 || awaitingListing };
}

function toggleSetKey(
  setter: (update: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void,
  key: string,
): void {
  setter((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
}

function useDerivedRoutes(options: {
  readonly rawPages: readonly IPageListEntry[];
  readonly scopeId: string;
  readonly kind: TContentKind;
  readonly term: string;
  readonly folded: ReadonlySet<string>;
}) {
  const { rawPages, scopeId, kind, term, folded } = options;
  const routes = useMemo(
    () => rawPages.filter((e) => !e.meta.endpoint && e.meta.scopeId === scopeId).map((e) => PagesPanelModel.routeVmOf(e, kind)),
    [rawPages, kind, scopeId],
  );
  const ranked = useMemo(() => PagesSearch.rankPaths(routes, term, (route) => route.pattern), [routes, term]);
  const searching = term.trim() !== '';
  const groups = useMemo(() => PagesPanelModel.groupRankedRoutes(ranked, kind), [ranked, kind]);
  const tree = useMemo(() => {
    const matches = new Map(ranked.map(({ item, match }) => [item, match]));
    return RouteTreeBuilder.build(ranked.map(({ item }) => item), (r) => r.pattern, searching ? (r) => matches.get(r) ?? null : undefined);
  }, [ranked, searching]);
  const treeRows = useMemo(() => PagesPanelModel.flattenTreeRows(tree, folded, searching), [tree, folded, searching]);
  return { routes, ranked, searching, groups, treeRows };
}

function renderListingGuard(
  pages: {
    isLoading(): boolean;
    isError(): boolean;
    isSuccess(): boolean;
    readonly serverError?: { readonly code: string };
    readonly serverData?: { readonly ok: boolean; readonly code?: string };
  },
  listed: string,
): ReactElement | null | undefined {
  if (pages.isLoading()) {
    return (
      <div className="pages-panel pages-panel__loading">
        <WorkbenchSkeleton variant="pages"
                           label={`Loading ${listed}`} />
      </div>
    );
  }
  if (pages.isError()) return <div className="pages-panel pages-panel__error">{listed} failed: {pages.serverError?.code}</div>;
  if (!pages.isSuccess()) return null;
  if (!pages.serverData?.ok) return <div className="pages-panel pages-panel__error">{listed} failed: {pages.serverData?.code}</div>;
  return undefined;
}

function EntityPanel({ words, compact }: { readonly words: IEntityWords; readonly compact: boolean }): ReactElement | null {
  const scopeId = useSelectedScope();
  const pages = useServerAction({ token: listPagesToken, input: { kind: words.kind, scopeId } });
  const own = useComponent().reference;
  const di = useDi(DI_CONTAINER_TOKEN);
  const query = useMemo(() => ensureQueryParams(di), [di]);
  const [term, setTerm] = useState<string>(() => query?.get(words.searchParam) ?? '');
  useEffect(() => {
    query?.set(words.searchParam, term.trim() ? term : null);
  }, [query, term, words.searchParam]);

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [flash, setFlash] = useState<{ name: string; stamp: number } | null>(null);
  const [creating, setCreating] = useState(false);
  const routeEls = useRef(new Map<string, HTMLLIElement>());
  const registerEl = (name: string, el: HTMLLIElement | null): void => {
    if (el) routeEls.current.set(name, el);
    else routeEls.current.delete(name);
  };
  const opener = useDocOpener(words.kind);
  const { busyPanel, frozen } = usePanelFreeze(pages.isSuccess() ? pages.serverData : null);

  const reveal = (name: string): void => {
    setTerm('');
    setFolded(new Set());
    setExpanded((prev) => new Set(prev).add(name));
    setFlash({ name, stamp: Date.now() });
    setTimeout(() => routeEls.current.get(name)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 0);
  };

  const rawPages = pages.isSuccess() && pages.serverData.ok ? pages.serverData.pages : [];
  const { routes, ranked, searching, groups, treeRows } = useDerivedRoutes({ rawPages, scopeId, kind: words.kind, term, folded });

  const guard = renderListingGuard(pages, words.title.toLowerCase());
  if (guard !== undefined) return guard;

  return (
    <TooltipHost>
      <div className={`pages-panel${frozen ? ' pages-panel--frozen' : ''}${compact ? ' pages-panel--compact' : ' pages-panel--tree'}`}
           data-test-id="pages-panel"
           data-kind={words.kind}
           data-layout={compact ? 'compact' : 'tree'}
           data-frozen={frozen || undefined}
           aria-busy={frozen || undefined}>
        <PanelToolbar words={words}
                      term={term}
                      frozen={frozen}
                      onTermChange={setTerm}
                      onCreate={() => setCreating(true)} />
        <EntityListBody words={words}
                        compact={compact}
                        searching={searching}
                        rankedCount={ranked.length}
                        groups={groups}
                        treeRows={treeRows}
                        expanded={expanded}
                        folded={folded}
                        flashName={flash?.name ?? null}
                        busyPanel={busyPanel}
                        opener={opener}
                        registerEl={registerEl}
                        onToggleExpanded={(name) => toggleSetKey(setExpanded, name)}
                        onExpandName={(name) => setExpanded((prev) => new Set(prev).add(name))}
                        onToggleFold={(path) => toggleSetKey(setFolded, path)} />
        {creating && (
          <CreateModal words={words}
                       routes={routes}
                       own={own}
                       onClose={() => setCreating(false)}
                       onJump={(name) => {
                         setCreating(false);
                         reveal(name);
                       }}
                       onCreated={(name, draftId) => {
                         setCreating(false);
                         reveal(name);
                         opener.openDraft(name, draftId);
                       }} />
        )}
      </div>
    </TooltipHost>
  );
}

const SPECIAL_VIEWS: Readonly<Record<string, () => ReactElement>> = {
  [DISTRIBUTIONS_SEGMENT]: () => <DistributionsView />,
  [API_SEGMENT]: () => <ApiView />,
  [SCOPES_SEGMENT]: () => <ScopesView />,
  [PEOPLE_SEGMENT]: () => <PeopleView />,
  [ROLES_SEGMENT]: () => <RolesView />,
  [SECRETS_SEGMENT]: () => <SecretsView />,
  [DOMAINS_SEGMENT]: () => <DomainsView />,
};

function resolveAskedSegment(kindParam: string | undefined, route: ReturnType<typeof useRoute>): string | undefined {
  const named = kindParam ? route?.params[kindParam] : undefined;
  if (typeof named === 'string') return named;
  if (Array.isArray(named)) return named.join('/');
  if (!kindParam || route || typeof window === 'undefined') return undefined;
  const located = WorkbenchAddress.parseWorkbenchPath(
    window.location.pathname,
    WorkbenchAddress.basePathOf(null, window.location.pathname),
    new URLSearchParams(window.location.search),
  );
  return PagesPanelModel.segmentOfView(located);
}

function NoSuchList({ asked }: { readonly asked: string }): ReactElement {
  const route = useRoute();
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, route?.path ?? '/');
  return (
    <div className="pages-panel pages-panel--none"
         data-test-id="pages-panel-none">
      <p>There is no list called “{asked}” — the workbench has pages, prefabs, the API and tile palettes.</p>
      <p>
        <Link href={`${base}/pages`}>The pages</Link>
        {'\u00A0· '}
        <Link href={`${base}/prefabs`}>The prefabs</Link>
      </p>
    </div>
  );
}

function PagesPanel(): ReactElement | null {
  const preview = useIsPreviewMode();
  const { kind: ownKind, compact = false, kindParam } = useSettings<IPagesPanelSettings>();
  const route = useRoute();
  const asked = resolveAskedSegment(kindParam, route);
  if (preview) {
    const previewKind: TContentKind = ownKind ?? (asked ? WorkbenchAddress.kindOfSegment(asked) ?? 'pages' : 'pages');
    return (
      <PagesPanelPreview words={previewKind === 'prefabs' ? PREFAB_WORDS : PAGE_WORDS}
                         compact={compact} />
    );
  }
  if (!ownKind && asked && SPECIAL_VIEWS[asked]) return SPECIAL_VIEWS[asked]();
  const kind: TContentKind | null = ownKind ?? (asked === undefined ? 'pages' : WorkbenchAddress.kindOfSegment(asked));
  if (kind === null) return <NoSuchList asked={asked ?? ''} />;
  return (
    <EntityPanel words={kind === 'prefabs' ? PREFAB_WORDS : PAGE_WORDS}
                 compact={compact} />
  );
}

export default markInternalTile(defineComponentSide<IPagesPanelSettings>({
  Component: PagesPanel,
  defaultSettings() {
    return { compact: false };
  },
}));
