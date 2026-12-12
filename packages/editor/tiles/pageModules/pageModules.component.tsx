/**
 * @ui-surface workbench.page-modules — Page modules weight inspector and page rules drawer
 * @ui-case workbench.page-modules.inspect-and-rules — Page modules drawer weighs reader bundles and edits page rules as draft steps
 */
// THE MODULES OF A PAGE — an editor tool showing what the open document makes a reader's
// browser fetch, grouped as a tree by package, plus version rules and first/repeat-visit sums.
import { defineComponentSide, useDiOptional, useIsPreviewMode } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { ReactElement, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { CANVAS_TOOL_TOKEN } from '../canvas/canvasTools';
import type { ICanvasToolContext } from '../canvas/canvasTools';
import { ServedPageAnalyzer, ServedPageRules } from './servedPage';
import type { IFileSize, IOrder, IPackageGroup, IServedFile, IWeight } from './servedPage';
import { defaultPageModulesMeasurer } from './pageModulesMeasurer';
import type { IMeasuredPage } from './pageModulesMeasurer';
import { FilesNode, GroupNode, TreeRow } from './pageModulesTree';
import type { IPageModulesTreeContext } from './pageModulesTree';
import { PageModulesRules } from './pageModulesRules';
import { ColumnsHeader, PanelHeader, VisitSummaryFooter } from './pageModulesSummary';
import type { IKindSummary } from './pageModulesSummary';
import './pageModules.css';

const ASSET_GROUP_SPECS = [
  { name: 'Loader', meta: 'loads the tiles', kind: 'js' as const },
  { name: 'Stylesheets', meta: 'of no tile', kind: 'css' as const },
  { name: 'Images', meta: 'of the page', kind: 'image' as const },
  { name: 'Fonts', meta: 'its styles declare', kind: 'font' as const },
  { name: 'Other files', meta: '', kind: 'other' as const },
] as const;

function useMeasuredPreview(tool: ICanvasToolContext, savedCount: number, asked: number): {
  readonly measured: IMeasuredPage | null;
  readonly failure: string | null;
  readonly busy: boolean;
} {
  const [measured, setMeasured] = useState<IMeasuredPage | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    const href = new URL(tool.previewHref(), window.location.href).href;
    defaultPageModulesMeasurer.measurePage(href, abort.signal, () => tool.loadedFonts())
      .then((done) => {
        setMeasured(done);
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailure(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [tool, savedCount, asked]);

  return { measured, failure, busy };
}

function useDerivedPageData(measured: IMeasuredPage | null, order: IOrder | null) {
  const catalogById = useMemo(() => new Map((measured?.catalog ?? []).map((item) => [item.id, item])), [measured]);
  const files = useMemo(() => measured?.files ?? [], [measured]);
  const counted = useMemo(() => files.filter((file) => !file.unused), [files]);
  const modules = useMemo(() => (measured ? ServedPageAnalyzer.pageModules(files, catalogById) : null), [measured, files, catalogById]);
  const sizes = useMemo(() => measured?.sizes ?? new Map<string, IFileSize>(), [measured]);
  const specifiers = useMemo(
    () => [...new Set([...(modules?.byId.values() ?? [])].filter((r) => r.kind === 'package').map((r) => r.title))].sort(),
    [modules],
  );
  const groups = useMemo(() => {
    const all = modules?.groups ?? [];
    const weight = (group: IPackageGroup): IWeight => ServedPageAnalyzer.weightOf(group.modules.flatMap((r) => r.files), sizes);
    if (order) return ServedPageRules.ordered({ rows: all, order, nameOf: (g) => g.name, weightOf: weight });
    return [...all.filter((g) => g.kind === 'distribution'), ...all.filter((g) => g.kind === 'package').sort((x, y) => weight(y).bytes - weight(x).bytes)];
  }, [modules, sizes, order]);
  const html: IWeight = measured ? { count: 1, bytes: measured.html.bytes, gzip: measured.html.gzip } : { count: 0, bytes: 0, gzip: 0 };
  const totalCounted = ServedPageAnalyzer.weightOf(counted, sizes);
  const first = ServedPageAnalyzer.addWeights(html, totalCounted);
  const byKind: IKindSummary[] = (['js', 'css', 'font', 'image'] as const).map((kind) => ({
    kind,
    weight: ServedPageAnalyzer.weightOf(counted.filter((f) => f.kind === kind), sizes),
    used: counted.filter((f) => f.kind === kind).length,
    declared: files.filter((f) => f.kind === kind).length,
  })).filter(({ declared }) => declared > 0);
  const unread = counted.filter((file) => !sizes.has(file.url)).length;
  const assets: readonly IServedFile[] = modules?.assets ?? [];
  const packagesWeight = ServedPageAnalyzer.weightOf([...(modules?.byId.values() ?? [])].flatMap((r) => r.files), sizes);
  const assetGroups = ASSET_GROUP_SPECS
    .map((group) => ({ ...group, files: assets.filter((f) => f.kind === group.kind) }))
    .filter((group) => group.files.length > 0);
  return { modules, sizes, specifiers, groups, html, totalCounted, first, byKind, unread, packagesWeight, assetGroups };
}

function PanelTreeSection({ order, onOrder, data, tree }: {
  readonly order: IOrder | null;
  readonly onOrder: (next: IOrder) => void;
  readonly data: ReturnType<typeof useDerivedPageData>;
  readonly tree: IPageModulesTreeContext;
}): ReactElement {
  return (
    <section className="page-modules__section page-modules__section--tree">
      <ColumnsHeader order={order}
                     onOrder={onOrder} />
      <TreeRow depth={0}
               open={tree.isOpen('packages')}
               onToggle={() => tree.toggle('packages')}
               name="Packages"
               meta={`${data.groups.length} package${data.groups.length === 1 ? '' : 's'}\u00A0· ${data.modules?.byId.size ?? 0} tiles`}
               weight={data.packagesWeight}
               weightTestId="page-modules-packages-weight"
               share={tree.shareOf(data.packagesWeight)}
               testId="page-modules-packages">
        {data.groups.map((group) => (
          <GroupNode key={group.key}
                     group={group}
                     depth={1}
                     tree={tree} />
        ))}
      </TreeRow>
      {data.assetGroups.map((group) => {
        const used = group.files.filter((file) => !file.unused);
        return (
          <FilesNode key={group.name}
                     name={group.name}
                     files={group.files}
                     counted={used}
                     tree={tree}
                     meta={`${group.meta}${group.meta ? '\u00A0· ' : ''}${used.length === group.files.length ? group.files.length : `${used.length} of ${group.files.length} used`}`} />
        );
      })}
      <TreeRow depth={0}
               open={null}
               name="Total"
               meta="the page's files — the HTML aside"
               weight={data.totalCounted}
               weightTestId="page-modules-total"
               testId="page-modules-total-row" />
    </section>
  );
}

function Panel({ tool }: { readonly tool: ICanvasToolContext }): ReactElement {
  const state = useSyncExternalStore(tool.session.subscribe, tool.session.snapshot, tool.session.snapshot);
  const [asked, setAsked] = useState(0);
  const { measured, failure, busy } = useMeasuredPreview(tool, state.savedCount, asked);
  const [said] = useState(() => ServedPageRules.readToolState(tool.readState()));
  const [order, setOrder] = useState<IOrder | null>(said.order);
  const [opened, setOpened] = useState<ReadonlySet<string>>(said.opened);
  useEffect(() => tool.writeState(ServedPageRules.writeToolState(order, opened)), [tool, order, opened]);

  const toggle = useCallback((key: string) => setOpened((was) => {
    const next = new Set(was);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  }), []);

  const data = useDerivedPageData(measured, order);
  const tree: IPageModulesTreeContext = {
    byId: data.modules?.byId ?? new Map(),
    sizes: data.sizes,
    order,
    isOpen: (key) => opened.has(key),
    toggle,
    shareOf: (weight) => (data.first.bytes ? weight.bytes / data.first.bytes : 0),
  };

  return (
    <div className="page-modules"
         data-test-id="page-modules"
         data-busy={busy || undefined}>
      <PanelHeader dirty={state.dirty}
                   busy={busy}
                   measured={measured}
                   unread={data.unread}
                   onRefresh={() => {
                     defaultPageModulesMeasurer.clearCatalogs();
                     setAsked((n) => n + 1);
                   }}
                   onClose={() => tool.close()} />
      <div className="page-modules__body">
        <PageModulesRules tool={tool}
                          state={state}
                          catalog={measured?.catalog ?? []}
                          specifiers={data.specifiers}
                          tree={tree} />
        {failure ? (
          <p className="page-modules__error"
             role="alert">{`Could not read the page: ${failure}`}</p>
        ) : null}
        <PanelTreeSection order={order}
                          onOrder={setOrder}
                          data={data}
                          tree={tree} />
      </div>
      <VisitSummaryFooter first={data.first}
                          html={data.html}
                          byKind={data.byKind}
                          tree={tree} />
    </div>
  );
}

function PageModulesPreview(): ReactElement {
  return (
    <div className="page-modules page-modules--bare"
         data-test-id="page-modules"
         data-page-modules-preview>
      Tiles of this page: 2 packages&nbsp;· 4 tiles&nbsp;· 38.4 kB first visit
    </div>
  );
}

function PageModules(): ReactElement {
  const preview = useIsPreviewMode();
  const tool = useDiOptional(CANVAS_TOOL_TOKEN);
  if (preview) return <PageModulesPreview />;
  if (!tool) {
    return <div className="page-modules page-modules--bare">The tiles of a page show over its canvas: open them from the canvas’s bar.</div>;
  }
  return <Panel tool={tool} />;
}

export default markInternalTile(defineComponentSide({
  Component: PageModules,
  defaultSettings() {
    return { label: 'Tiles of this page' };
  },
}));
