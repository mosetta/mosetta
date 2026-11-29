import { Link } from '@mosetta/react';
import type { ITelemetryCatalogGroup, ITelemetryEventSchema, ITelemetryFieldSchema } from '@mosetta/telemetry/schema';
import type { ReactElement } from 'react';
import { TelemetryStateStore } from '../../src/telemetry/telemetryState';

export interface IFilteredCatalogGroup {
  readonly group: ITelemetryCatalogGroup;
  readonly events: readonly ITelemetryEventSchema[];
}

export interface ICatalogEventCardProps {
  readonly event: ITelemetryEventSchema;
  readonly base: string;
  readonly scopeId: string;
  readonly withActiveTime: (baseQuery: string) => string;
}

/** Pure filtering and chart-query builders for the telemetry schema catalog. */
export class TelemetryCatalogHelper {
  static chartQueryForEvent(event: ITelemetryEventSchema): string {
    const entries = Object.entries(event.fields);
    const numField = entries.find(([, f]) => f.type === 'number');
    if (numField) return `event=${event.name} | p95(${numField[0]}) by route`;
    const enumField = entries.find(([, f]) => f.type === 'enum');
    if (enumField) return `event=${event.name} | count by ${enumField[0]}`;
    return `event=${event.name} | count by route`;
  }

  static filterGroup(group: ITelemetryCatalogGroup, needle: string): ITelemetryEventSchema[] {
    if (!needle) return [...group.events];
    const groupHit = group.brand.toLowerCase().includes(needle)
      || (group.tileName?.toLowerCase().includes(needle) ?? false);
    if (groupHit) return [...group.events];
    return group.events.filter((ev) => TelemetryCatalogHelper.eventMatchesNeedle(ev, needle));
  }

  static partitionGroups(
    groups: readonly ITelemetryCatalogGroup[],
    needle: string,
  ): {
    readonly paletteGroups: readonly IFilteredCatalogGroup[];
    readonly hostGroups: readonly IFilteredCatalogGroup[];
  } {
    const paletteGroups: IFilteredCatalogGroup[] = [];
    const hostGroups: IFilteredCatalogGroup[] = [];
    for (const group of groups) {
      const matched = TelemetryCatalogHelper.filterGroup(group, needle);
      if (matched.length === 0) continue;
      if (group.source === 'host') hostGroups.push({ group, events: matched });
      else paletteGroups.push({ group, events: matched });
    }
    return { paletteGroups, hostGroups };
  }

  private static eventMatchesNeedle(ev: ITelemetryEventSchema, needle: string): boolean {
    if (ev.name.toLowerCase().includes(needle)) return true;
    if (ev.description?.toLowerCase().includes(needle)) return true;
    return Object.entries(ev.fields).some(([key, field]) => TelemetryCatalogHelper.fieldMatchesNeedle(key, field, needle));
  }

  private static fieldMatchesNeedle(key: string, field: ITelemetryFieldSchema, needle: string): boolean {
    if (key.toLowerCase().includes(needle) || field.type.toLowerCase().includes(needle)) return true;
    if (field.description?.toLowerCase().includes(needle)) return true;
    return field.values?.some((v) => v.toLowerCase().includes(needle)) ?? false;
  }
}

interface ICatalogFieldValueCellProps {
  readonly eventName: string;
  readonly fieldName: string;
  readonly field: ITelemetryFieldSchema;
  readonly base: string;
  readonly scopeId: string;
  readonly withActiveTime: (baseQuery: string) => string;
}

function CatalogFieldValueCell({
  eventName,
  fieldName,
  field,
  base,
  scopeId,
  withActiveTime,
}: ICatalogFieldValueCellProps): ReactElement {
  if (field.type === 'enum' && field.values?.length) {
    return (
      <div className="tel-catalog__enums">
        {field.values.map((val) => (
          <Link key={val}
                className="tel-chip"
                href={TelemetryStateStore.buildPageHref({
                  base,
                  section: 'events',
                  q: withActiveTime(`event=${eventName} ${fieldName}=${val}`),
                  scopeId,
                })}>
            {val}
          </Link>
        ))}
      </div>
    );
  }
  if (field.type === 'number') {
    return (
      <div className="tel-catalog__enums">
        {field.unit ? <span className="tel-mono">{field.unit}</span> : null}
        <Link className="tel-chip"
              href={TelemetryStateStore.buildPageHref({
                base,
                section: 'metrics',
                q: withActiveTime(`event=${eventName} | p95(${fieldName}) by route`),
                scopeId,
              })}>
          p95({fieldName})
        </Link>
      </div>
    );
  }
  return <span className="tel-card__meta">—</span>;
}

interface ICatalogFieldsTableProps {
  readonly eventName: string;
  readonly fieldEntries: ReadonlyArray<readonly [string, ITelemetryFieldSchema]>;
  readonly base: string;
  readonly scopeId: string;
  readonly withActiveTime: (baseQuery: string) => string;
}

function CatalogFieldsTable({
  eventName,
  fieldEntries,
  base,
  scopeId,
  withActiveTime,
}: ICatalogFieldsTableProps): ReactElement {
  return (
    <table className="tel-table tel-catalog__fields">
      <thead>
        <tr>
          <th>Field</th>
          <th>Type</th>
          <th>Values / Unit</th>
          <th>Description</th>
        </tr>
      </thead>
      <tbody>
        {fieldEntries.map(([fieldName, field]) => (
          <tr key={fieldName}>
            <td className="tel-mono">
              {fieldName}
              {field.required ? (
                <span className="tel-catalog__req"
                      title="Required">
                  *
                </span>
              ) : null}
            </td>
            <td>
              <span className="tel-catalog__type">{field.type}</span>
            </td>
            <td>
              <CatalogFieldValueCell eventName={eventName}
                                     fieldName={fieldName}
                                     field={field}
                                     base={base}
                                     scopeId={scopeId}
                                     withActiveTime={withActiveTime} />
            </td>
            <td className="tel-card__meta">{field.description || '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function CatalogEventCard({
  event,
  base,
  scopeId,
  withActiveTime,
}: ICatalogEventCardProps): ReactElement {
  const fieldEntries = Object.entries(event.fields);
  const eventsHref = TelemetryStateStore.buildPageHref({
    base,
    section: 'events',
    q: withActiveTime(`event=${event.name}`),
    scopeId,
  });
  const metricsHref = TelemetryStateStore.buildPageHref({
    base,
    section: 'metrics',
    q: withActiveTime(TelemetryCatalogHelper.chartQueryForEvent(event)),
    scopeId,
  });

  return (
    <article className="tel-catalog__event"
             data-test-id={`telemetry-catalog-event-${event.name}`}>
      <div className="tel-catalog__event-head">
        <div className="tel-catalog__event-title">
          <Link className="tel-catalog__event-name"
                href={eventsHref}>
            {event.name}
          </Link>
          {event.stage ? (
            <span className={`tel-badge${event.stage === 'client' ? ' tel-badge--client' : ''}`}>
              {event.stage}
            </span>
          ) : null}
          {event.kind && event.kind !== 'event' ? (
            <span className={`tel-badge${event.kind === 'error' ? ' tel-badge--error' : ' tel-badge--warn'}`}>
              {event.kind}
            </span>
          ) : null}
        </div>
        <div className="tel-catalog__actions">
          <Link className="tel-chip"
                href={eventsHref}>
            View events
          </Link>
          <Link className="tel-chip"
                href={metricsHref}>
            Chart
          </Link>
        </div>
      </div>

      {event.description ? <p className="tel-catalog__desc">{event.description}</p> : null}

      {fieldEntries.length > 0 ? (
        <CatalogFieldsTable eventName={event.name}
                            fieldEntries={fieldEntries}
                            base={base}
                            scopeId={scopeId}
                            withActiveTime={withActiveTime} />
      ) : (
        <div className="tel-catalog__nofields">System columns only (no custom attributes).</div>
      )}
    </article>
  );
}
