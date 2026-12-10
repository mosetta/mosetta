// Presentational items, icons, branch rows, and item-building helpers for the BlockPicker.
import { useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import type { IBlueprintNode } from '@mosetta/core';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { IPathMatch } from '../pagesPanel/pagesSearch';
import { BlockPickerModel, PREFABS_BRANCH, RECENT_BRANCH } from './blockPickerModel';
import type { IPickItem } from './blockPickerModel';
import type { TLatestOf } from './blockVariants';
import type { IPreviewTarget } from './componentPreview';

const PREVIEW_DELAY_MS = 200;

function Lit({ text, match }: { text: string; match: IPathMatch | null }): ReactElement {
  if (!match || match.indices.length === 0) return <>{text}</>;
  const lit = new Set(match.indices);
  const parts: ReactNode[] = [];
  let run = '';
  let runLit = lit.has(0);
  const flush = (key: number): void => {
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

const PrefabIcon = (
  <svg viewBox="0 0 24 24"
       aria-hidden="true">
    <rect width="24"
          height="24"
          rx="6"
          fill="#7c3aed" />
    <path d="M6 7.5h12v4H6zM6 14h5v3.5H6zM13 14h5v3.5h-5z"
          fill="none"
          stroke="#fff"
          strokeWidth="1.6"
          strokeLinejoin="round" />
  </svg>
);

function BlockIcon({ item }: { item: IPickItem }): ReactElement {
  if (item.kind === 'prefab') return <span className="block-picker__icon">{PrefabIcon}</span>;
  const url = item.component?.iconUrl;
  return url ? (
    <img className="block-picker__icon"
         src={url}
         alt=""
         loading="lazy"
         draggable={false} />
  ) : (
    <span className="block-picker__icon block-picker__icon--initial"
          aria-hidden="true">{item.label.slice(0, 1).toUpperCase()}</span>
  );
}

function BranchTitle({ branch, distribution }: { branch: string; distribution: IDistributionEntry | undefined }): ReactElement {
  if (!distribution) return <>{branch}</>;
  return (
    <>
      {distribution.iconUrl ? (
        <img className="block-picker__branch-icon"
             src={distribution.iconUrl}
             alt=""
             draggable={false} />
      ) : null}
      <span>{distribution.title}</span>
    </>
  );
}

function BranchVersion({ namespace, versions, chosen, onChoose }: {
  namespace: string;
  versions: readonly string[];
  chosen: string | undefined;
  onChoose: (version: string) => void;
}): ReactElement {
  if (versions.length < 2) {
    return <span className="block-picker__branch-id">{`${namespace}@${chosen ?? versions[0] ?? ''}`}</span>;
  }
  return (
    <Select className="block-picker__version"
            testId="palette-branch-version"
            ariaLabel={`The version of ${namespace} to insert`}
            searchable={versions.length > 5}
            stopPropagation
            value={chosen ?? versions[0] ?? ''}
            options={versions.map((version, i) => ({
              value: version,
              label: i === 0 ? `${version}\u00A0· latest` : version,
            }))}
            onChange={onChoose} />
  );
}

export function PickerRow({ item, match, active, inert, showTag, onHover, onLeave, onPick }: {
  readonly item: IPickItem;
  readonly match: IPathMatch | null;
  readonly active: boolean;
  readonly inert: boolean;
  readonly showTag: boolean;
  readonly onHover: (row: HTMLElement) => void;
  readonly onLeave: () => void;
  readonly onPick: (() => void) | undefined;
}): ReactElement {
  return (
    <li className={`block-picker__item${active ? ' block-picker__item--active' : ''}${inert ? ' block-picker__item--inert' : ''}`}
        data-active={active || undefined}
        data-recent={item.branch === RECENT_BRANCH || undefined}
        {...(item.kind === 'prefab'
          ? { 'data-test-id': 'palette-prefab-row', 'data-prefab': item.label }
          : { 'data-test-id': 'palette-item-row', 'data-component': item.key, 'data-has-editor': item.component!.hasEditor })}
        onMouseEnter={(e) => onHover(e.currentTarget)}
        onMouseLeave={onLeave}
        onClick={onPick}>
      <BlockIcon item={item} />
      <span className="block-picker__name">
        <Lit text={item.label}
             match={match} />
      </span>
      {item.library ? (
        <span className="block-picker__branch-tag"
              title="Placed live: the page always takes this prefab's current form">live</span>
      ) : null}
      {showTag ? <span className="block-picker__branch-tag">{BlockPickerModel.tagOf(item)}</span> : null}
    </li>
  );
}

export function PickerBranch({ branch, list, collapsed, distribution, versions, chosen, onToggle, onChooseVersion, renderRow }: {
  readonly branch: string;
  readonly list: readonly IPickItem[];
  readonly collapsed: boolean;
  readonly distribution: IDistributionEntry | undefined;
  readonly versions: readonly string[];
  readonly chosen: string | undefined;
  readonly onToggle: () => void;
  readonly onChooseVersion: (version: string) => void;
  readonly renderRow: (item: IPickItem) => ReactElement;
}): ReactElement {
  return (
    <li className="block-picker__branch"
        data-branch={branch}
        data-collapsed={collapsed || undefined}>
      <div className="block-picker__branch-head">
        <button type="button"
                className="block-picker__branch-title"
                data-test-id="palette-branch-toggle"
                data-action="toggle-branch"
                aria-expanded={!collapsed}
                onClick={onToggle}>
          <span className="block-picker__chevron"
                aria-hidden="true">
            <svg viewBox="0 0 10 10">
              <path d="M3 1.5L6.5 5L3 8.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6" />
            </svg>
          </span>
          <BranchTitle branch={branch}
                       distribution={distribution} />
        </button>
        {branch === RECENT_BRANCH || branch === PREFABS_BRANCH ? null : (
          <BranchVersion namespace={branch}
                         versions={versions}
                         chosen={chosen}
                         onChoose={onChooseVersion} />
        )}
      </div>
      {!collapsed && <ul className="block-picker__leaves">{list.map(renderRow)}</ul>}
    </li>
  );
}

/** Delays mounting a hover preview bubble until the pointer rests on a row. */
export function usePreviewHover(components: readonly ICatalogEntry[], latest: TLatestOf): {
  readonly preview: IPreviewTarget | null;
  readonly armPreview: (item: IPickItem, row: HTMLElement) => void;
  readonly dropPreview: () => void;
} {
  const [preview, setPreview] = useState<IPreviewTarget | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const dropPreview = (): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setPreview(null);
  };
  const libraryRootOf = (component: ICatalogEntry): string | undefined => components.find((entry) => entry.isRoot
    && entry.reference.namespace === component.reference.namespace
    && entry.reference.version === component.reference.version)?.id;
  const armPreview = (item: IPickItem, row: HTMLElement): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    const { top, left, right } = row.getBoundingClientRect();
    if (item.prefab) {
      const { doc } = item.prefab;
      timer.current = setTimeout(() => setPreview({
        reference: item.key,
        hasEditor: true,
        anchor: { top, left, right },
        tree: { rootReference: doc.reference, children: doc.children as unknown as IBlueprintNode[] },
      }), PREVIEW_DELAY_MS);
      return;
    }
    const component = item.component;
    if (!component?.hasEditor) {
      setPreview(null);
      return;
    }
    timer.current = setTimeout(() => setPreview({
      reference: component.id,
      hasEditor: component.hasEditor,
      ...(component.base ? { base: component.base } : {}),
      libraryRoot: libraryRootOf(component),
      latest,
      anchor: { top, left, right },
    }), PREVIEW_DELAY_MS);
  };
  return { preview, armPreview, dropPreview };
}
