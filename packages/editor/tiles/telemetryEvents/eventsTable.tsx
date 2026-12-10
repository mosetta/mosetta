import type { ITelemetryEvent } from '@mosetta/telemetry';
import { Fragment, type ReactElement } from 'react';
import { TelemetryFormat } from '../../src/telemetry/telemetryFormat';
import { TelemetryEventDetail } from './eventDetail';

export interface ITelemetryEventsTableProps {
  readonly events: readonly ITelemetryEvent[];
  readonly expandedIndex: number | null;
  readonly onToggleExpand: (index: number | null) => void;
  readonly onAddFilter: (field: string, value: string) => void;
}

interface ITelemetryEventRowProps {
  readonly event: ITelemetryEvent;
  readonly index: number;
  readonly isExpanded: boolean;
  readonly onToggleExpand: (index: number | null) => void;
  readonly onAddFilter: (field: string, value: string) => void;
}

function stageBadgeClass(event: ITelemetryEvent, isErr: boolean): string {
  if (isErr) return 'tel-badge tel-badge--error';
  if (event.level === 'warn') return 'tel-badge tel-badge--warn';
  if (event.stage === 'client') return 'tel-badge tel-badge--client';
  return 'tel-badge';
}

function formatTileLabel(event: ITelemetryEvent): string {
  if (!event.tileName) return '—';
  return `${event.tileName}${event.tileSide ? `:${event.tileSide}` : ''}`;
}

function formatDurationAndStatus(event: ITelemetryEvent): string {
  const dur = event.durationMs ? `${event.durationMs}ms` : '—';
  const status = event.statusCode ? `\u00A0· ${event.statusCode}` : '';
  return `${dur}${status}`;
}

function TelemetryEventRow({
  event,
  index,
  isExpanded,
  onToggleExpand,
  onAddFilter,
}: ITelemetryEventRowProps): ReactElement {
  const isErr = event.kind === 'error' || event.level === 'error' || event.statusCode >= 500;
  const dt = TelemetryFormat.formatEventDateTime(event.ts);

  return (
    <Fragment>
      <tr className={`tel-row${isErr ? ' tel-row--error' : ''}`}
          onClick={() => onToggleExpand(isExpanded ? null : index)}>
        <td className="tel-mono tel-date-cell"
            title={event.ts}>
          {dt.date}
        </td>
        <td className="tel-mono"
            title={event.ts}>
          {dt.time}
        </td>
        <td>
          <span className={stageBadgeClass(event, isErr)}>
            {event.stage}
          </span>
        </td>
        <td className="tel-mono">
          <button type="button"
                  className="tel-chip"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAddFilter('event', event.name);
                  }}>
            {event.name}
          </button>
        </td>
        <td className="tel-mono">
          {event.route ? (
            <button type="button"
                    className="tel-chip"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAddFilter('route', event.route);
                    }}>
              {event.route}
            </button>
          ) : (event.path || '—')}
        </td>
        <td className="tel-mono">{formatTileLabel(event)}</td>
        <td className="tel-mono">{formatDurationAndStatus(event)}</td>
        <td>
          {event.traceId ? (
            <button type="button"
                    className="tel-chip"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAddFilter('trace', event.traceId);
                    }}>
              {event.traceId.slice(0, 13)}
            </button>
          ) : '—'}
        </td>
        <td>
          {event.message ? <div>{event.message}</div> : null}
          <div>
            {Object.entries(event.attrs).slice(0, 6).map(([k, v]) => (
              <button key={k}
                      type="button"
                      className="tel-chip"
                      onClick={(e) => {
                        e.stopPropagation();
                        onAddFilter(`data.${k}`, String(v ?? ''));
                      }}>
                {`${k}=${String(v ?? '')}`}
              </button>
            ))}
          </div>
        </td>
      </tr>
      {isExpanded ? (
        <tr>
          <td colSpan={9}
              className="tel-detail">
            <TelemetryEventDetail event={event} />
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}

export function TelemetryEventsTable({
  events,
  expandedIndex,
  onToggleExpand,
  onAddFilter,
}: ITelemetryEventsTableProps): ReactElement {
  if (events.length === 0) {
    return <div className="tel-empty">No events match the current query.</div>;
  }

  return (
    <table className="tel-table"
           data-test-id="telemetry-events-table">
      <thead>
        <tr>
          <th>Date</th>
          <th>Time</th>
          <th>Stage</th>
          <th>Event</th>
          <th>Route / Path</th>
          <th>Tile</th>
          <th>Dur / Status</th>
          <th>Trace</th>
          <th>Details &amp; Data</th>
        </tr>
      </thead>
      <tbody>
        {events.map((ev, idx) => (
          <TelemetryEventRow key={`row-${idx}-${ev.ts}`}
                             event={ev}
                             index={idx}
                             isExpanded={expandedIndex === idx}
                             onToggleExpand={onToggleExpand}
                             onAddFilter={onAddFilter} />
        ))}
      </tbody>
    </table>
  );
}
