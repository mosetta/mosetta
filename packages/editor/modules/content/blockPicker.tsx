// The BLOCK PICKER: what can be inserted, and the insert itself. One component for the two places
// that offer blocks — the canvas's insert popover (opened by a "+" in the preview) and the docked
// palette panel.
//
// - the REAL provider catalog (the `content` server module) plus the published LAYOUTS
//   (pages under /_layouts/, embedded live by a unit node);
// - a SEARCH field on top: empty, the list is grouped by provider in folding branches; typed, it
//   is one flat list ranked by fuzzySearch (typos and the other keyboard layout forgiven), the
//   matched letters lit. Arrows walk the list, Enter inserts, Escape gives up;
// - a pick INSERTS at the picked place: a block's module is loaded through the holder to seed its
//   settings from defaultSettings() (copy-on-insert — the runtime never merges settings);
// - holding a row shows the block in a preview bubble (componentPreview.tsx).
import { ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { useDi, useLocalStorageKey } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import { EServerActionStart } from '@distrojs/server-action/client';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { EditingSession, ICatalogEntry, IInsertionPoint, unitReference } from '@distrojs/content';
import { listComponentsToken, listPagesToken } from './contentCommon';
import { publishVocabulary } from './blockVocabulary';
import { ComponentPreview, IPreviewTarget } from './componentPreview';
import { rankFuzzy } from './fuzzySearch';
import type { IPathMatch } from '../pagesPanel/pagesSearch';
import './workbenchScale.css';
import './blockPicker.css';

interface IComponentModuleShape {
  defaultSettings?: () => Record<string, unknown>;
}

/** which branches the user folded away — an arrangement, like the dock's; never content */
export const COLLAPSED_KEY = 'distrojs-editor:palette-collapsed';

/** pages living here are LAYOUTS — frames other pages embed live */
const LAYOUTS_PREFIX = '/_layouts/';

/**
 * How long a row must be held before its preview appears. Sweeping the list would otherwise mount
 * a module tree per row it passed under — and fire whatever those modules ask their server for.
 */
const PREVIEW_DELAY_MS = 200;

/** one thing the picker offers */
interface IPickItem {
  readonly key: string;
  readonly kind: 'layout' | 'component';
  /** what the row says */
  readonly label: string;
  /** what the search matches against */
  readonly text: string;
  /** the branch it folds under (the provider, or "layouts") */
  readonly branch: string;
  readonly component?: ICatalogEntry;
  readonly layout?: string;
}

/** the label with the matched letters lit */
function Lit({ text, match }: { text: string; match: IPathMatch | null }) {
  if (!match || match.indices.length === 0) return <>{text}</>;
  const lit = new Set(match.indices);
  const parts: ReactNode[] = [];
  let run = '';
  let runLit = lit.has(0);
  const flush = (key: number) => {
    if (run) parts.push(runLit ? <mark key={key}>{run}</mark> : run);
    run = '';
  };
  for (let i = 0; i < text.length; i += 1) {
    if (lit.has(i) !== runLit) {
      flush(i);
      runLit = lit.has(i);
    }
    run += text[i];
  }
  flush(text.length);
  return <>{parts}</>;
}

export interface IBlockPickerProps {
  readonly session: EditingSession;
  /** the place a pick inserts into; null — the rows only show, there is nowhere to put a block */
  readonly point: IInsertionPoint | null;
  /** the search takes the focus on mount (the popover opens to be typed into) */
  readonly autoFocus?: boolean;
  /** Escape in the search: the caller closes what it opened */
  readonly onCancel?: () => void;
  /** a specimen catalog instead of the server's (a palette preview); no layouts, nothing remembered */
  readonly specimen?: readonly ICatalogEntry[];
}

export function BlockPicker({ session, point, autoFocus, onCancel, specimen }: IBlockPickerProps) {
  const catalog = useServerAction({ token: listComponentsToken, input: {}, ...(specimen ? { start: EServerActionStart.START_MANUAL } : {}) });
  const pages = useServerAction({ token: listPagesToken, input: {}, ...(specimen ? { start: EServerActionStart.START_MANUAL } : {}) });
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const di = useDi(DI_CONTAINER_TOKEN);
  const collapsed = useLocalStorageKey<string[]>(COLLAPSED_KEY, []);
  const [term, setTerm] = useState('');
  const [active, setActive] = useState(0);
  const [preview, setPreview] = useState<IPreviewTarget | null>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // the catalog in hand names the blocks a TEXT paste builds with — told once, workbench-wide
  useEffect(() => {
    if (catalog.isSuccess() && catalog.serverData.ok) publishVocabulary(di, catalog.serverData.components);
  }, [catalog, di]);
  useEffect(() => {
    if (autoFocus) searchRef.current?.focus();
  }, [autoFocus]);
  useEffect(() => () => {
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
  }, []);

  const components: readonly ICatalogEntry[] = specimen
    ?? (catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : []);
  const layouts = !specimen && pages.isSuccess() && pages.serverData.ok
    ? pages.serverData.pages.filter((p) => p.livePattern?.startsWith(LAYOUTS_PREFIX))
    : [];

  const items = useMemo((): IPickItem[] => [
    ...layouts.map((p): IPickItem => ({
      key: `layout:${p.name}`, kind: 'layout', label: `layout · ${p.name}`, text: `layout ${p.name}`, branch: 'layouts', layout: p.name,
    })),
    // a page ROOT is not a block: it is what a page names as its own root, it takes the tree as a
    // prop and can never be someone's child. The build marks it; the picker skips it.
    ...components.filter((c) => !c.isRoot).map((c): IPickItem => ({
      key: c.id,
      kind: 'component',
      label: c.reference.name,
      text: c.reference.name,
      branch: `${c.reference.namespace}@${c.reference.version}`,
      component: c,
    })),
  ], [layouts, components]);

  const searching = term.trim() !== '';
  const ranked = useMemo(() => (searching ? rankFuzzy(items, term, (item) => item.text) : []), [items, term, searching]);

  // a specimen shows every branch open and remembers nothing: the fold is the REAL workbench's
  const isCollapsed = (branch: string) => !specimen && collapsed.value.includes(branch);
  const groups = new Map<string, IPickItem[]>();
  for (const item of items) groups.set(item.branch, [...(groups.get(item.branch) ?? []), item]);
  // the rows the keyboard walks: the ranked list, or every row of an open branch
  const visible: IPickItem[] = searching
    ? ranked.map(({ item }) => item)
    : [...groups].flatMap(([branch, list]) => (isCollapsed(branch) ? [] : list));
  const activeIndex = Math.min(active, Math.max(0, visible.length - 1));
  useEffect(() => setActive(0), [term]);

  const dropPreview = () => {
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
    previewTimer.current = null;
    setPreview(null);
  };

  // a block's OWN library may ship a root module (the catalog marks one), and that root is who
  // knows how to render its blocks — a provider on another binding is hosted through it
  const libraryRootOf = (component: ICatalogEntry) => components.find((entry) => entry.isRoot
    && entry.reference.namespace === component.reference.namespace
    && entry.reference.version === component.reference.version)?.id;

  const armPreview = (item: IPickItem, row: HTMLElement) => {
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
    // a preview is DECLARED on the editor facet; without one there is nothing to show
    const component = item.component;
    if (!component?.hasEditor) {
      setPreview(null);
      return;
    }
    const { top, left, right } = row.getBoundingClientRect();
    previewTimer.current = setTimeout(() => setPreview({
      reference: component.id,
      hasEditor: component.hasEditor,
      libraryRoot: libraryRootOf(component),
      anchor: { top, left, right },
    }), PREVIEW_DELAY_MS);
  };

  const pick = async (item: IPickItem | undefined) => {
    if (!item || !point || !session.snapshot().doc) return;
    dropPreview();
    if (item.kind === 'layout') {
      // a layout node carries no settings and no module of its own — it expands on the server
      session.insertNode(unitReference(item.layout!), {});
      return;
    }
    const loaded: { module?: unknown } | undefined = holder.loadModule
      ? await holder.loadModule(item.key)
      : holder.getModule(item.key);
    const mod = loaded?.module as IComponentModuleShape | undefined;
    session.insertNode(item.key, mod?.defaultSettings ? mod.defaultSettings() : {});
  };

  const toggleBranch = (branch: string) => {
    dropPreview();
    if (specimen) return;
    collapsed.setValue(isCollapsed(branch)
      ? collapsed.value.filter((name) => name !== branch)
      : [...collapsed.value, branch]);
  };

  // the keyboard's row stays in sight
  useEffect(() => {
    listRef.current?.querySelector('[data-active]')?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, term]);

  const row = (item: IPickItem, match: IPathMatch | null) => {
    const index = visible.indexOf(item);
    return (
      <li key={item.key}
          className={`block-picker__item${index === activeIndex ? ' block-picker__item--active' : ''}${point ? '' : ' block-picker__item--inert'}`}
          data-active={index === activeIndex || undefined}
          {...(item.kind === 'layout'
            ? { 'data-test-id': 'palette-layout-row', 'data-layout': item.layout }
            : { 'data-test-id': 'palette-item-row', 'data-component': item.key, 'data-has-editor': item.component!.hasEditor })}
          onMouseEnter={(e) => {
            setActive(index);
            armPreview(item, e.currentTarget);
          }}
          onMouseLeave={dropPreview}
          onClick={point ? () => void pick(item) : undefined}>
        <span className="block-picker__name"><Lit text={item.label}
                                                  match={match} /></span>
        {searching ? <span className="block-picker__branch-tag">{item.branch}</span> : null}
      </li>
    );
  };

  const loading = !specimen && catalog.isLoading();
  const failure = specimen ? null
    : catalog.isError() ? catalog.serverError.code
      : catalog.isSuccess() && !catalog.serverData.ok ? catalog.serverData.code : null;

  return (
    <div className="block-picker"
         data-test-id="block-picker"
         onScroll={dropPreview}>
      <input ref={searchRef}
             className="block-picker__search"
             data-test-id="block-picker-search"
             type="search"
             placeholder="Search blocks — typos and the other keyboard layout are fine"
             value={term}
             spellCheck={false}
             autoComplete="off"
             onChange={(e) => setTerm(e.target.value)}
             onKeyDown={(e) => {
               if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                 e.preventDefault();
                 dropPreview();
                 const step = e.key === 'ArrowDown' ? 1 : -1;
                 setActive((visible.length + activeIndex + step) % Math.max(1, visible.length));
               } else if (e.key === 'Enter') {
                 e.preventDefault();
                 void pick(visible[activeIndex]);
               } else if (e.key === 'Escape') {
                 e.preventDefault();
                 e.stopPropagation();
                 if (term) setTerm('');
                 else onCancel?.();
               }
             }} />
      {loading ? <div className="block-picker__note">Loading blocks…</div> : null}
      {failure ? <div className="block-picker__error">catalog failed: {failure}</div> : null}
      <ul ref={listRef}
          className="block-picker__list">
        {searching ? (
          ranked.length === 0
            ? <li className="block-picker__note">Nothing matches “{term.trim()}”</li>
            : ranked.map(({ item, match }) => row(item, match))
        ) : [...groups].map(([branch, list]) => (
          <li key={branch}
              className="block-picker__branch"
              data-branch={branch}
              data-collapsed={isCollapsed(branch) || undefined}>
            <button type="button"
                    className="block-picker__branch-title"
                    data-test-id="palette-branch-toggle"
                    data-action="toggle-branch"
                    aria-expanded={!isCollapsed(branch)}
                    onClick={() => toggleBranch(branch)}>
              <span className="block-picker__chevron"
                    aria-hidden="true">
                <svg viewBox="0 0 10 10">
                  <path d="M3 1.5L6.5 5L3 8.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6" />
                </svg>
              </span>
              {branch}
            </button>
            {!isCollapsed(branch) && (
              <ul className="block-picker__leaves">
                {list.map((item) => row(item, null))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {/* always rendered: the preview application lives as long as the picker, and a new row
            only hands it a new tree (ADR-0034) */}
      <ComponentPreview target={preview} />
    </div>
  );
}
