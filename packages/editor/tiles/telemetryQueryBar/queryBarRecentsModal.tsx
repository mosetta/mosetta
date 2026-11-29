import { useEffect, useState, type ReactElement } from 'react';
import { TelemetryFormat } from '../../src/telemetry/telemetryFormat';
import type { IRecentTelemetryQuery } from '../../src/telemetry/telemetryRecents';

export interface IRecentsModalProps {
  readonly open: boolean;
  readonly recents: readonly IRecentTelemetryQuery[];
  readonly onSelect: (query: string) => void;
  readonly onRemove: (query: string) => void;
  readonly onClearAll: () => void;
  readonly onClose: () => void;
}

interface IRecentsTableProps {
  readonly recentsCount: number;
  readonly visible: readonly IRecentTelemetryQuery[];
  readonly onSelect: (query: string) => void;
  readonly onRemove: (query: string) => void;
}

function filterRecents(recents: readonly IRecentTelemetryQuery[], filterText: string): readonly IRecentTelemetryQuery[] {
  const needle = filterText.trim().toLowerCase();
  if (!needle) return recents;
  return recents.filter((r) => r.query.toLowerCase().includes(needle) || r.usedAt.toLowerCase().includes(needle));
}

function RecentsTable({ recentsCount, visible, onSelect, onRemove }: IRecentsTableProps): ReactElement {
  if (visible.length === 0) {
    return (
      <div className="tel-empty">
        {recentsCount === 0
          ? 'No recent queries yet. Run a query to save it here.'
          : 'No recent queries match the filter.'}
      </div>
    );
  }

  return (
    <table className="tel-table">
      <thead>
        <tr>
          <th>Used at</th>
          <th>Query</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {visible.map((item) => (
          <tr key={item.query}
              className="tel-row"
              onClick={() => onSelect(item.query)}>
            <td className="tel-mono tel-recents__date"
                title={item.usedAt}>
              {TelemetryFormat.formatUsedAt(item.usedAt)}
            </td>
            <td className="tel-mono tel-recents__query">{item.query}</td>
            <td className="tel-recents__del">
              <button type="button"
                      className="tel-btn tel-btn--sm"
                      aria-label={`Remove ${item.query}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemove(item.query);
                      }}>
                ×
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function RecentsModal({
  open,
  recents,
  onSelect,
  onRemove,
  onClearAll,
  onClose,
}: IRecentsModalProps): ReactElement | null {
  const [filterText, setFilterText] = useState('');

  useEffect(() => {
    if (!open) return undefined;
    setFilterText('');
    if (typeof window === 'undefined') return undefined;
    const onKey = (ev: globalThis.KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const visible = filterRecents(recents, filterText);

  return (
    <div className="tel-modal-backdrop"
         data-test-id="telemetry-recents-modal"
         onClick={onClose}>
      <div className="tel-modal"
           role="dialog"
           aria-modal="true"
           aria-label="Recent telemetry queries"
           onClick={(e) => e.stopPropagation()}>
        <div className="tel-modal__head">
          <div>
            <h2 className="tel-modal__title">Recent Queries</h2>
            <div className="tel-card__meta">Stored locally in this browser (deduplicated, up to 30).</div>
          </div>
          <div className="tel-modal__head-actions">
            {recents.length > 0 ? (
              <button type="button"
                      className="tel-btn tel-btn--sm"
                      data-test-id="telemetry-recents-clear"
                      onClick={onClearAll}>
                Clear all
              </button>
            ) : null}
            <button type="button"
                    className="tel-btn tel-btn--sm"
                    aria-label="Close recent queries"
                    onClick={onClose}>
              ×
            </button>
          </div>
        </div>

        {recents.length > 4 ? (
          <input className="tel-modal__search"
                 type="search"
                 aria-label="Filter recent queries"
                 placeholder="Filter recent queries…"
                 value={filterText}
                 onChange={(e) => setFilterText(e.target.value)} />
        ) : null}

        <div className="tel-modal__body">
          <RecentsTable recentsCount={recents.length}
                        visible={visible}
                        onSelect={onSelect}
                        onRemove={onRemove} />
        </div>
      </div>
    </div>
  );
}
