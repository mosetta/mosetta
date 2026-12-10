// Tree rows and package/module/dependency/asset renderers for the PageModules tool.
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { ServedPageAnalyzer, ServedPageRules } from './servedPage';
import type { IDependencyEdge, IFileSize, IModuleRow, IOrder, IPackageGroup, IServedFile, IWeight, TFileKind } from './servedPage';

export const KIND_LABELS: Readonly<Record<TFileKind, string>> = {
  js: 'JS', css: 'CSS', image: 'Images', font: 'Fonts', other: 'Other',
};

export interface IPageModulesTreeContext {
  readonly byId: ReadonlyMap<string, IModuleRow>;
  readonly sizes: ReadonlyMap<string, IFileSize>;
  readonly order: IOrder | null;
  isOpen(key: string): boolean;
  toggle(key: string): void;
  shareOf(weight: IWeight): number;
}

const NOTHING: IWeight = { count: 0, bytes: 0, gzip: 0 };

const CHEVRON_ICON = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M6 3.5L10.5 8 6 12.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const kindsOf = (files: readonly IServedFile[]): string => [
  ...new Set(files.map((file) => KIND_LABELS[file.kind].toLowerCase())),
].join(' + ');

const fileName = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/').pop() ?? url);

function edgesInOrder(edges: readonly IDependencyEdge[], tree: IPageModulesTreeContext): IDependencyEdge[] {
  return ServedPageRules.ordered({
    rows: edges,
    order: tree.order,
    nameOf: (edge) => edge.label,
    weightOf: (edge) => {
      const target = edge.loadedId ? tree.byId.get(edge.loadedId) : undefined;
      return target ? ServedPageAnalyzer.weightOf(target.files, tree.sizes) : NOTHING;
    },
  });
}

export function Weight({ weight, testId, quiet }: {
  readonly weight: IWeight;
  readonly testId?: string;
  readonly quiet?: boolean;
}): ReactElement {
  return (
    <span className={`page-modules__weight${quiet ? ' page-modules__weight--quiet' : ''}`}
          data-test-id={testId}
          data-bytes={weight.bytes}>
      <span className="page-modules__bytes">{ServedPageAnalyzer.formatBytes(weight.bytes)}</span>
      <span className="page-modules__gzip">{weight.gzip === null ? '' : `${ServedPageAnalyzer.formatBytes(weight.gzip)} gz`}</span>
    </span>
  );
}

export function TreeRow({ depth, open, onToggle, name, meta, weight, weightTestId, share, quiet, testId, data, children }: {
  readonly depth: number;
  readonly open: boolean | null;
  readonly onToggle?: () => void;
  readonly name: ReactNode;
  readonly meta?: ReactNode;
  readonly weight?: IWeight;
  readonly weightTestId?: string;
  readonly share?: number;
  readonly quiet?: boolean;
  readonly testId?: string;
  readonly data?: Record<string, string | undefined>;
  readonly children?: ReactNode;
}): ReactElement {
  const barStyle: CSSProperties & Record<string, string | number> = share === undefined
    ? { '--depth': depth }
    : { '--depth': depth, '--share': `${Math.min(100, share * 100).toFixed(2)}%`, '--hue': ServedPageRules.shareHue(share) };
  return (
    <div className={`page-modules__node${quiet ? ' page-modules__node--quiet' : ''}`}
         data-test-id={testId}
         {...data}>
      <div className={`page-modules__line${share === undefined ? '' : ' page-modules__line--bar'}`}
           style={barStyle}
           onClick={open === null ? undefined : onToggle}>
        {open === null ? <span className="page-modules__opener page-modules__opener--none" /> : (
          <button type="button"
                  className={`page-modules__opener${open ? ' page-modules__opener--open' : ''}`}
                  data-test-id="page-modules-toggle"
                  aria-expanded={open}
                  aria-label={open ? 'Fold' : 'Unfold'}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggle?.();
                  }}>
            {CHEVRON_ICON}
          </button>
        )}
        <span className="page-modules__name">{name}</span>
        <span className="page-modules__meta">{meta}</span>
        {weight ? (
          <Weight weight={weight}
                  testId={weightTestId}
                  quiet={quiet} />
        ) : null}
      </div>
      {open ? children : null}
    </div>
  );
}

function VersionOf({ edge }: { readonly edge: IDependencyEdge }): ReactElement {
  if (edge.given === null) {
    return <span className="page-modules__version page-modules__version--absent">{`${edge.asked}\u00A0· not fetched up front`}</span>;
  }
  if (!edge.crossed) return <span className="page-modules__version">{edge.asked}</span>;
  return (
    <span className={`page-modules__version page-modules__version--crossed${edge.lower ? ' page-modules__version--lower' : ''}`}
          data-tooltip={edge.lower
            ? `Asks for ${edge.asked}; the page gives it an older ${edge.given} — a rule pins it lower`
            : `Asks for ${edge.asked}; the page runs ${edge.given} — one copy for the whole page`}>
      <s>{edge.asked}</s>
      {`\u00A0→ ${edge.given}`}
    </span>
  );
}

function DependencyNode({ edge, depth, path, ancestors, tree }: {
  readonly edge: IDependencyEdge;
  readonly depth: number;
  readonly path: string;
  readonly ancestors: readonly string[];
  readonly tree: IPageModulesTreeContext;
}): ReactElement {
  const target = edge.loadedId ? tree.byId.get(edge.loadedId) : undefined;
  const key = `${path}>${edge.label}`;
  const openable = Boolean(target && target.dependencies.length && !ancestors.includes(target.id));
  const open = openable ? tree.isOpen(key) : null;
  const weight = target ? ServedPageAnalyzer.weightOf(target.files, tree.sizes) : undefined;
  return (
    <TreeRow depth={depth}
             open={open}
             onToggle={() => tree.toggle(key)}
             name={edge.label}
             meta={<VersionOf edge={edge} />}
             weight={weight}
             share={weight ? tree.shareOf(weight) : undefined}
             testId="page-modules-dep"
             data={{ 'data-dep': edge.label, 'data-crossed': edge.crossed ? '' : undefined, 'data-lower': edge.lower ? '' : undefined }}>
      {target && open ? edgesInOrder(target.dependencies, tree).map((next) => (
        <DependencyNode key={next.id}
                        edge={next}
                        depth={depth + 1}
                        path={key}
                        ancestors={[...ancestors, target.id]}
                        tree={tree} />
      )) : null}
    </TreeRow>
  );
}

function ModuleNode({ row, group, depth, tree }: {
  readonly row: IModuleRow;
  readonly group: string;
  readonly depth: number;
  readonly tree: IPageModulesTreeContext;
}): ReactElement {
  const key = `${group}/${row.title}`;
  const open = row.dependencies.length ? tree.isOpen(key) : null;
  const weight = ServedPageAnalyzer.weightOf(row.files, tree.sizes);
  return (
    <TreeRow depth={depth}
             open={open}
             onToggle={() => tree.toggle(key)}
             name={row.title}
             meta={kindsOf(row.files)}
             weight={weight}
             share={tree.shareOf(weight)}
             testId="page-modules-module"
             data={{ 'data-module': row.id, 'data-kind': row.kind }}>
      {open ? edgesInOrder(row.dependencies, tree).map((edge) => (
        <DependencyNode key={edge.id}
                        edge={edge}
                        depth={depth + 1}
                        path={key}
                        ancestors={[row.id]}
                        tree={tree} />
      )) : null}
    </TreeRow>
  );
}

export function GroupNode({ group, depth, tree }: {
  readonly group: IPackageGroup;
  readonly depth: number;
  readonly tree: IPageModulesTreeContext;
}): ReactElement {
  const weight = ServedPageAnalyzer.weightOf(group.modules.flatMap((row) => row.files), tree.sizes);
  const noun = group.kind === 'distribution' ? 'block' : 'tile';
  const open = tree.isOpen(group.key);
  const rows = open
    ? ServedPageRules.ordered({
      rows: group.modules,
      order: tree.order,
      nameOf: (row) => row.title,
      weightOf: (row) => ServedPageAnalyzer.weightOf(row.files, tree.sizes),
    })
    : [];
  return (
    <TreeRow depth={depth}
             open={open}
             onToggle={() => tree.toggle(group.key)}
             name={group.name}
             meta={`${group.version}\u00A0· ${group.modules.length} ${noun}${group.modules.length === 1 ? '' : 's'}`}
             weight={weight}
             share={tree.shareOf(weight)}
             testId="page-modules-group"
             data={{ 'data-group': group.key, 'data-kind': group.kind }}>
      {rows.map((row) => (
        <ModuleNode key={row.id}
                    row={row}
                    group={group.key}
                    depth={depth + 1}
                    tree={tree} />
      ))}
    </TreeRow>
  );
}

export function FilesNode({ name, files, counted, tree, meta }: {
  readonly name: string;
  readonly files: readonly IServedFile[];
  readonly counted: readonly IServedFile[];
  readonly tree: IPageModulesTreeContext;
  readonly meta: string;
}): ReactElement {
  const key = `files:${name}`;
  const weight = ServedPageAnalyzer.weightOf(counted, tree.sizes);
  const sorted = ServedPageRules.ordered({
    rows: files,
    order: tree.order,
    nameOf: (file) => fileName(file.url),
    weightOf: (file) => ServedPageAnalyzer.weightOf([file], tree.sizes),
  });
  return (
    <TreeRow depth={0}
             open={tree.isOpen(key)}
             onToggle={() => tree.toggle(key)}
             name={name}
             meta={meta}
             weight={weight}
             share={tree.shareOf(weight)}
             testId="page-modules-files"
             data={{ 'data-files': name }}>
      {sorted.map((file) => {
        const hasSize = tree.sizes.has(file.url);
        const fileWeight = hasSize ? ServedPageAnalyzer.weightOf([file], tree.sizes) : undefined;
        return (
          <TreeRow key={file.url}
                   depth={1}
                   open={null}
                   name={fileName(file.url)}
                   meta={file.unused ? 'the text does not use it — not fetched' : file.lazy ? 'when it comes into view' : KIND_LABELS[file.kind]}
                   weight={fileWeight}
                   share={fileWeight && !file.unused ? tree.shareOf(fileWeight) : undefined}
                   quiet={file.unused}
                   testId="page-modules-asset" />
        );
      })}
    </TreeRow>
  );
}
