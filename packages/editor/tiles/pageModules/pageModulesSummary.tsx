// Header, columns bar, and first/repeat-visit footer for PageModules.
import type { ReactElement } from 'react';
import { ServedPageRules } from './servedPage';
import type { IOrder, IWeight, TFileKind } from './servedPage';
import type { IMeasuredPage } from './pageModulesMeasurer';
import { KIND_LABELS, TreeRow } from './pageModulesTree';
import type { IPageModulesTreeContext } from './pageModulesTree';

export interface IKindSummary {
  readonly kind: TFileKind;
  readonly weight: IWeight;
  readonly used: number;
  readonly declared: number;
}

const COLUMNS = [
  ['name', 'package\u00A0· version', ''],
  ['size', 'size', ' page-modules__bytes'],
  ['gzip', 'gzip', ' page-modules__gzip'],
] as const;

export function PanelHeader({ dirty, busy, measured, unread, onRefresh, onClose }: {
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly measured: IMeasuredPage | null;
  readonly unread: number;
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}): ReactElement {
  const status = dirty
    ? 'saving — the numbers follow the saved draft'
    : busy
      ? 'reading the page…'
      : measured
        ? `as a reader gets it\u00A0· ${measured.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${unread ? `\u00A0· ${unread} file(s) could not be read` : ''}`
        : '';
  return (
    <header className="page-modules__head">
      <span className="page-modules__title">Tiles of this page</span>
      <span className="page-modules__status"
            data-test-id="page-modules-status">{status}</span>
      <button type="button"
              className="page-modules__action"
              data-test-id="page-modules-refresh"
              data-tooltip="Read the page again"
              aria-label="Read the page again"
              onClick={onRefresh}>
        ↻
      </button>
      <button type="button"
              className="page-modules__action"
              data-test-id="page-modules-close"
              data-tooltip="Close"
              aria-label="Close"
              onClick={onClose}>
        ×
      </button>
    </header>
  );
}

export function ColumnsHeader({ order, onOrder }: {
  readonly order: IOrder | null;
  readonly onOrder: (next: IOrder) => void;
}): ReactElement {
  return (
    <div className="page-modules__columns"
         data-test-id="page-modules-columns">
      {COLUMNS.map(([by, label, cell]) => (
        <button key={by}
                type="button"
                className={`page-modules__column${cell}${order?.by === by ? ' page-modules__column--on' : ''}`}
                data-test-id="page-modules-order"
                data-order={by}
                data-direction={order?.by === by ? (order.descending ? 'down' : 'up') : undefined}
                data-tooltip={by === 'name' ? 'Order by name' : `Order by ${label}`}
                onClick={() => onOrder(ServedPageRules.nextOrder(order, by))}>
          {label}
          {order?.by === by ? (order.descending ? ' ↓' : ' ↑') : ''}
        </button>
      ))}
    </div>
  );
}

export function VisitSummaryFooter({ first, html, byKind, tree }: {
  readonly first: IWeight;
  readonly html: IWeight;
  readonly byKind: readonly IKindSummary[];
  readonly tree: IPageModulesTreeContext;
}): ReactElement {
  return (
    <footer className="page-modules__sum"
            data-test-id="page-modules-sum">
      <TreeRow depth={0}
               open={tree.isOpen('first-visit')}
               onToggle={() => tree.toggle('first-visit')}
               name="First visit"
               meta="everything a new visitor fetches"
               weight={first}
               weightTestId="page-modules-first-visit"
               testId="page-modules-visit"
               data={{ 'data-visit': 'first' }}>
        {byKind.map(({ kind, weight, used, declared }) => (
          <TreeRow key={kind}
                   depth={1}
                   open={null}
                   name={KIND_LABELS[kind]}
                   meta={used === declared ? `${used} file${used === 1 ? '' : 's'}` : `${used} of ${declared} — the rest the text does not use`}
                   weight={weight}
                   share={tree.shareOf(weight)}
                   testId="page-modules-kind"
                   data={{ 'data-kind': kind }} />
        ))}
        <TreeRow depth={1}
                 open={null}
                 name="HTML"
                 meta="the page itself"
                 weight={html}
                 share={tree.shareOf(html)}
                 testId="page-modules-kind"
                 data={{ 'data-kind': 'html' }} />
      </TreeRow>
      <TreeRow depth={0}
               open={tree.isOpen('repeat-visit')}
               onToggle={() => tree.toggle('repeat-visit')}
               name="Repeat visit"
               meta="the HTML; the rest comes from the browser's cache"
               weight={html}
               weightTestId="page-modules-repeat-visit"
               testId="page-modules-visit"
               data={{ 'data-visit': 'repeat' }}>
        <TreeRow depth={1}
                 open={null}
                 name="HTML"
                 meta="the page itself"
                 weight={html} />
        <TreeRow depth={1}
                 open={null}
                 name={byKind.map(({ kind }) => KIND_LABELS[kind]).join(', ')}
                 meta="never change under their address: kept by the browser"
                 weight={{ count: 0, bytes: 0, gzip: 0 }} />
      </TreeRow>
    </footer>
  );
}
