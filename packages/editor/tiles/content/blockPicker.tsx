// The BLOCK PICKER: what can be inserted, and the insert itself. Shared by the canvas's insert
// popover and the docked palette panel.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { compareVersions, EditingSession, ICatalogEntry, IInsertionPoint } from '@mosetta/content';
import type { IDistributionEntry, ILibraryPrefabEntry } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import { useLocalStorageKey } from '@mosetta/react/internal';
import { useServerAction } from '@mosetta/react/server-action';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { EServerActionStart } from '@mosetta/server-action/client';
import type { IPathMatch } from '../pagesPanel/pagesSearch';
import './workbenchScale.css';
import './blockPicker.css';
import { PickerBranch, PickerRow, usePreviewHover } from './blockPickerItems';
import {
  BlockPickerModel,
  COLLAPSED_KEY,
  RECENT_BLOCKS_KEY,
  RECENT_BRANCH,
} from './blockPickerModel';
import type { IPickItem } from './blockPickerModel';
import { latestIn } from './blockVariants';
import { publishVocabulary } from './blockVocabulary';
import { catalogVersions } from './catalogVersions';
import { ComponentPreview } from './componentPreview';
import { listComponentsToken } from './contentCommon';
import { useDisabledDistributions } from './disconnected';
import { rankFuzzy } from './fuzzySearch';
import { useProjectPrefabs } from './projectPrefabs';
import { SearchField } from './searchField';

export { COLLAPSED_KEY, RECENT_BLOCKS_KEY } from './blockPickerModel';

const RECENT_BLOCKS = 5;

export interface IBlockPickerProps {
  readonly session: EditingSession;
  readonly point: IInsertionPoint | null;
  readonly autoFocus?: boolean;
  readonly onCancel?: () => void;
  readonly specimen?: readonly ICatalogEntry[];
}

function usePickerCatalog(specimen: readonly ICatalogEntry[] | undefined): {
  readonly components: readonly ICatalogEntry[];
  readonly distributions: readonly IDistributionEntry[];
  readonly libraryPrefabs: readonly ILibraryPrefabEntry[];
  readonly loading: boolean;
  readonly failure: string | null;
} {
  const catalog = useServerAction({ token: listComponentsToken, input: {}, ...(specimen ? { start: EServerActionStart.START_MANUAL } : {}) });
  const di = useDi(DI_CONTAINER_TOKEN);
  useEffect(() => {
    if (catalog.isSuccess() && catalog.serverData.ok) publishVocabulary(di, catalog.serverData.components);
  }, [catalog, di]);
  const disabled = useDisabledDistributions();
  const ok = !specimen && catalog.isSuccess() && catalog.serverData.ok;
  const components: readonly ICatalogEntry[] = specimen
    ?? (ok ? catalog.serverData.components.filter((c) => !disabled.includes(c.reference.namespace)) : []);
  const distributions: readonly IDistributionEntry[] = ok ? catalog.serverData.distributions ?? [] : [];
  const libraryPrefabs: readonly ILibraryPrefabEntry[] = useMemo(() => {
    const all = ok ? catalog.serverData.prefabs ?? [] : [];
    const internal = new Set(distributions.filter((d) => d.internal).map((d) => d.namespace));
    const seen = new Set<string>();
    return all.filter((p) => !disabled.includes(p.namespace) && !internal.has(p.namespace) && !seen.has(p.reference) && Boolean(seen.add(p.reference)));
  }, [ok, catalog, disabled, distributions]);
  const loading = !specimen && catalog.isLoading();
  const failure = specimen ? null
    : catalog.isError() ? catalog.serverError.code
      : catalog.isSuccess() && !catalog.serverData.ok ? catalog.serverData.code : null;
  return { components, distributions, libraryPrefabs, loading, failure };
}

function useBlockPickerModel(session: EditingSession, specimen: readonly ICatalogEntry[] | undefined, term: string): {
  readonly components: readonly ICatalogEntry[];
  readonly loading: boolean;
  readonly failure: string | null;
  readonly versions: ReturnType<typeof catalogVersions>;
  readonly latest: ReturnType<typeof latestIn>;
  readonly chosen: Readonly<Record<string, string>>;
  readonly setChosen: (next: Readonly<Record<string, string>>) => void;
  readonly versionOf: (namespace: string) => string | undefined;
  readonly offered: (c: ICatalogEntry) => boolean;
  readonly searching: boolean;
  readonly ranked: ReturnType<typeof rankFuzzy<IPickItem>>;
  readonly groups: Map<string, IPickItem[]>;
  readonly visible: IPickItem[];
  readonly collapsed: ReturnType<typeof useLocalStorageKey<string[]>>;
  readonly recent: ReturnType<typeof useLocalStorageKey<string[]>>;
  readonly isCollapsed: (branch: string) => boolean;
  readonly toggleBranch: (branch: string) => void;
} {
  const { components, distributions, libraryPrefabs, loading, failure } = usePickerCatalog(specimen);
  const project = useProjectPrefabs(!specimen);
  const editingPrefab = session.snapshot().kind === 'prefabs';
  const collapsed = useLocalStorageKey<string[]>(COLLAPSED_KEY, []);
  const recent = useLocalStorageKey<string[]>(RECENT_BLOCKS_KEY, []);
  const [chosen, setChosen] = useState<Readonly<Record<string, string>>>({});
  const versions = useMemo(() => catalogVersions(components, distributions), [components, distributions]);
  const latest = useMemo(() => latestIn(components.map((c) => c.id)), [components]);
  const versionOf = (namespace: string): string | undefined => chosen[namespace] ?? versions.latest(namespace);
  const offered = (c: ICatalogEntry): boolean => {
    const version = versionOf(c.reference.namespace);
    return version === undefined || compareVersions(c.reference.version, version) === 0;
  };
  const items = useMemo(() => BlockPickerModel.buildItems({
    components,
    libraryPrefabs,
    projectPrefabs: project.prefabs,
    projectNamespace: project.namespace,
    specimen: Boolean(specimen),
    editingPrefab,
  }), [components, libraryPrefabs, project, specimen, editingPrefab]);
  const shown = useMemo(() => items.filter((item) => !item.component || offered(item.component)), [items, chosen, versions]);
  const searching = term.trim() !== '';
  const ranked = useMemo(() => {
    if (!searching) return [];
    const found = rankFuzzy(shown, term, (item) => item.text);
    return [...found.filter((r) => r.item.kind === 'prefab'), ...found.filter((r) => r.item.kind !== 'prefab')];
  }, [shown, term, searching]);
  const isCollapsed = (branch: string): boolean => !specimen && collapsed.value.includes(branch);
  const groups = BlockPickerModel.buildGroups(items, shown, specimen ? [] : recent.value);
  const visible: IPickItem[] = searching
    ? ranked.map(({ item }) => item)
    : [...groups].flatMap(([branch, list]) => (isCollapsed(branch) ? [] : list));
  const toggleBranch = (branch: string): void => {
    if (specimen) return;
    collapsed.setValue(isCollapsed(branch)
      ? collapsed.value.filter((name) => name !== branch)
      : [...collapsed.value, branch]);
  };
  return { components, loading, failure, versions, latest, chosen, setChosen, versionOf, offered, searching, ranked, groups, visible, collapsed, recent, isCollapsed, toggleBranch };
}

function PickerSearchBox({ searchRef, term, onChange, onKeyDown }: {
  readonly searchRef: React.RefObject<HTMLInputElement | null>;
  readonly term: string;
  readonly onChange: (value: string) => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
}): ReactElement {
  return (
    <SearchField className="block-picker__search-field">
      <input ref={searchRef}
             className="block-picker__search"
             data-test-id="block-picker-search"
             type="search"
             placeholder="Search blocks — typos and the other keyboard layout are fine"
             value={term}
             spellCheck={false}
             autoComplete="off"
             onChange={(e) => onChange(e.target.value)}
             onKeyDown={onKeyDown} />
    </SearchField>
  );
}

function handlePickerKeyDown(e: KeyboardEvent<HTMLInputElement>, actions: {
  readonly visible: readonly IPickItem[];
  readonly activeIndex: number;
  readonly term: string;
  readonly dropPreview: () => void;
  readonly setActive: (next: number) => void;
  readonly setTerm: (value: string) => void;
  readonly pick: (item: IPickItem | undefined) => void;
  readonly onCancel?: () => void;
}): void {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    actions.dropPreview();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    actions.setActive((actions.visible.length + actions.activeIndex + step) % Math.max(1, actions.visible.length));
  } else if (e.key === 'Enter') {
    e.preventDefault();
    actions.pick(actions.visible[actions.activeIndex]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (actions.term) actions.setTerm('');
    else actions.onCancel?.();
  }
}

export function BlockPicker({ session, point, autoFocus, onCancel, specimen }: IBlockPickerProps): ReactElement {
  const holder = useDi(TILES_HOLDER_TOKEN);
  const [term, setTerm] = useState('');
  const [active, setActive] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const model = useBlockPickerModel(session, specimen, term);
  const { preview, armPreview, dropPreview } = usePreviewHover(model.components, model.latest);
  const activeIndex = Math.min(active, Math.max(0, model.visible.length - 1));

  useEffect(() => {
    if (autoFocus) searchRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  useEffect(() => setActive(0), [term]);
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector('[data-active]');
    if (!list || !row) return;
    const visible = list.getBoundingClientRect();
    const item = row.getBoundingClientRect();
    // Scroll only the results. Moving an ancestor would shift the Canvas insertion anchor.
    if (item.top < visible.top) list.scrollTop -= visible.top - item.top;
    else if (item.bottom > visible.bottom) list.scrollTop += item.bottom - visible.bottom;
  }, [activeIndex, term]);

  const pick = async (item: IPickItem | undefined): Promise<void> => {
    if (!item || !point || !session.snapshot().doc) return;
    dropPreview();
    if (!specimen) model.recent.setValue([item.key, ...model.recent.value.filter((key) => key !== item.key)].slice(0, RECENT_BLOCKS));
    await BlockPickerModel.insertItem(holder, session, item);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => handlePickerKeyDown(e, {
    visible: model.visible, activeIndex, term, dropPreview, setActive, setTerm, pick: (item) => void pick(item), onCancel,
  });

  const renderRow = (item: IPickItem, match: IPathMatch | null): ReactElement => {
    const index = model.visible.indexOf(item);
    return (
      <PickerRow key={item.key}
                 item={item}
                 match={match}
                 active={index === activeIndex}
                 inert={!point}
                 showTag={model.searching || (item.branch === RECENT_BRANCH && Boolean(item.component) && !model.offered(item.component!))}
                 onHover={(row) => {
                   setActive(index);
                   armPreview(item, row);
                 }}
                 onLeave={dropPreview}
                 onPick={point ? () => void pick(item) : undefined} />
    );
  };

  return (
    <div className="block-picker"
         data-test-id="block-picker"
         onScroll={dropPreview}>
      <PickerSearchBox searchRef={searchRef}
                       term={term}
                       onChange={setTerm}
                       onKeyDown={handleKeyDown} />
      {model.loading ? <div className="block-picker__note">Loading blocks…</div> : null}
      {model.failure ? <div className="block-picker__error">blocks failed to load: {model.failure}</div> : null}
      <ul ref={listRef}
          className="block-picker__list">
        {model.searching ? (
          model.ranked.length === 0
            ? <li className="block-picker__note">Nothing matches “{term.trim()}”</li>
            : model.ranked.map(({ item, match }) => renderRow(item, match))
        ) : [...model.groups].map(([branch, list]) => {
          const v = model.versionOf(branch);
          return (
            <PickerBranch key={branch}
                          branch={branch}
                          list={list}
                          collapsed={model.isCollapsed(branch)}
                          distribution={v === undefined ? undefined : model.versions.distribution(branch, v)}
                          versions={model.versions.versions(branch)}
                          chosen={v}
                          onToggle={() => {
                            dropPreview();
                            model.toggleBranch(branch);
                          }}
                          onChooseVersion={(version) => {
                            dropPreview();
                            model.setChosen({ ...model.chosen, [branch]: version });
                          }}
                          renderRow={(item) => renderRow(item, null)} />
          );
        })}
      </ul>
      <ComponentPreview target={preview} />
    </div>
  );
}
