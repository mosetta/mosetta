import { defineComponentSide, Link, markInternalTile, useRoute } from '@mosetta/react';
import { extractQueryTimeRange, setQueryTimeRange } from '@mosetta/telemetry/query';
import type { IProjectTelemetryCatalog, ITelemetryCatalogGroup, ITelemetryEventSchema } from '@mosetta/telemetry/schema';
import { useEffect, useMemo, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { basePathOf } from '../workbench/workbenchAddress';
import { beginTelemetryFetch, readTelemetryError, telemetryPageHref, useTelemetryQueryState } from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

function chartQueryForEvent(event: ITelemetryEventSchema): string {
  const entries = Object.entries(event.fields);
  const numField = entries.find(([, f]) => f.type === 'number');
  if (numField) {
    return `event=${event.name} | p95(${numField[0]}) by route`;
  }
  const enumField = entries.find(([, f]) => f.type === 'enum');
  if (enumField) {
    return `event=${event.name} | count by ${enumField[0]}`;
  }
  return `event=${event.name} | count by route`;
}

function groupMatchesFilter(group: ITelemetryCatalogGroup, needle: string): ITelemetryEventSchema[] {
  if (!needle) return [...group.events];
  const groupHit = group.brand.toLowerCase().includes(needle)
    || (group.tileName?.toLowerCase().includes(needle) ?? false);
  if (groupHit) return [...group.events];
  return group.events.filter((ev) => {
    if (ev.name.toLowerCase().includes(needle)) return true;
    if (ev.description?.toLowerCase().includes(needle)) return true;
    return Object.entries(ev.fields).some(([key, field]) => (
      key.toLowerCase().includes(needle)
      || field.type.toLowerCase().includes(needle)
      || (field.description?.toLowerCase().includes(needle) ?? false)
      || (field.values?.some((v) => v.toLowerCase().includes(needle)) ?? false)
    ));
  });
}

function TelemetryCatalog() {
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const scopeId = useSelectedScope();
  const { q, rev } = useTelemetryQueryState();
  const activeTime = extractQueryTimeRange(q);
  const withActiveTime = (baseQuery: string): string => (activeTime && activeTime !== 'custom' ? setQueryTimeRange(baseQuery, activeTime) : baseQuery);
  const [catalog, setCatalog] = useState<IProjectTelemetryCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry/catalog');
  const base = basePathOf(route?.pattern ?? null, pathname);

  useEffect(() => {
    if (!endpoint) return undefined;
    const ctrl = new AbortController();
    const done = beginTelemetryFetch();
    setLoading(true);
    setError(null);
    fetch(`${endpoint}/schema`, { credentials: 'include', signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(await readTelemetryError(res, 'Telemetry schema request failed'));
        return (await res.json()) as IProjectTelemetryCatalog;
      })
      .then((data) => {
        setCatalog(data);
        setLoading(false);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load telemetry event catalog');
        setLoading(false);
      })
      .finally(() => {
        done();
      });
    return () => {
      ctrl.abort();
      done();
    };
  }, [endpoint, rev]);

  const needle = search.trim().toLowerCase();
  const { paletteGroups, hostGroups } = useMemo(() => {
    const palette: Array<{ readonly group: ITelemetryCatalogGroup; readonly events: readonly ITelemetryEventSchema[] }> = [];
    const host: Array<{ readonly group: ITelemetryCatalogGroup; readonly events: readonly ITelemetryEventSchema[] }> = [];
    for (const group of catalog?.groups ?? []) {
      const matched = groupMatchesFilter(group, needle);
      if (matched.length === 0) continue;
      if (group.source === 'host') host.push({ group, events: matched });
      else palette.push({ group, events: matched });
    }
    return { paletteGroups: palette, hostGroups: host };
  }, [catalog, needle]);

  if (!endpoint) return null;

  const renderEventCard = (ev: ITelemetryEventSchema) => {
    const fieldEntries = Object.entries(ev.fields);
    const eventsHref = telemetryPageHref(base, 'events', { q: withActiveTime(`event=${ev.name}`) }, scopeId);
    const metricsHref = telemetryPageHref(base, 'metrics', { q: withActiveTime(chartQueryForEvent(ev)) }, scopeId);

    return (
      <article key={ev.name}
               className="tel-catalog__event"
               data-test-id={`telemetry-catalog-event-${ev.name}`}>
        <div className="tel-catalog__event-head">
          <div className="tel-catalog__event-title">
            <Link className="tel-catalog__event-name"
                  href={eventsHref}>
              {ev.name}
            </Link>
            {ev.stage ? (
              <span className={`tel-badge${ev.stage === 'client' ? ' tel-badge--client' : ''}`}>
                {ev.stage}
              </span>
            ) : null}
            {ev.kind && ev.kind !== 'event' ? (
              <span className={`tel-badge${ev.kind === 'error' ? ' tel-badge--error' : ' tel-badge--warn'}`}>
                {ev.kind}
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

        {ev.description ? (
          <p className="tel-catalog__desc">{ev.description}</p>
        ) : null}

        {fieldEntries.length > 0 ? (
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
                    {field.type === 'enum' && field.values?.length ? (
                      <div className="tel-catalog__enums">
                        {field.values.map((val) => (
                          <Link key={val}
                                className="tel-chip"
                                href={telemetryPageHref(base, 'events', { q: withActiveTime(`event=${ev.name} ${fieldName}=${val}`) }, scopeId)}>
                            {val}
                          </Link>
                        ))}
                      </div>
                    ) : field.type === 'number' ? (
                      <div className="tel-catalog__enums">
                        {field.unit ? <span className="tel-mono">{field.unit}</span> : null}
                        <Link className="tel-chip"
                              href={telemetryPageHref(base, 'metrics', { q: withActiveTime(`event=${ev.name} | p95(${fieldName}) by route`) }, scopeId)}>
                          p95({fieldName})
                        </Link>
                      </div>
                    ) : (
                      <span className="tel-card__meta">—</span>
                    )}
                  </td>
                  <td className="tel-card__meta">{field.description || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="tel-catalog__nofields">System columns only (no custom attributes).</div>
        )}
      </article>
    );
  };

  const totalPaletteEvents = (catalog?.groups ?? [])
    .filter((g) => g.source === 'palette')
    .reduce((sum, g) => sum + g.events.length, 0);

  return (
    <div className="tel-block"
         data-test-id="telemetry-catalog">
      {error ? <div className="tel-error">{error}</div> : null}

      <div className="tel-card">
        <div className="tel-card__head">
          <div>
            <h2 className="tel-card__title">Event Schema Catalog</h2>
            <div className="tel-card__meta">
              {loading && !catalog
                ? 'Loading declared schemas…'
                : `${catalog?.events.length ?? 0} total events · ${totalPaletteEvents} from connected palettes · schema #${catalog?.schemaHash ?? '—'}`}
            </div>
          </div>
          <input className="tel-catalog__search"
                 type="search"
                 aria-label="Filter catalog"
                 data-test-id="telemetry-catalog-filter"
                 placeholder="Filter by event, field, enum, or palette…"
                 value={search}
                 onChange={(e) => setSearch(e.target.value)} />
        </div>

        <section className="tel-catalog__section"
                 data-test-id="telemetry-catalog-palettes">
          <h3 className="tel-catalog__section-title">Connected Palettes</h3>
          {paletteGroups.length === 0 ? (
            <div className="tel-catalog__empty">
              {needle
                ? 'No connected palette events match the filter.'
                : 'No connected palettes declare custom events yet. Add a <tile>.events.ts file or telemetryEvents entry in mosetta.json using defineTelemetryEvent() and defineTelemetryEvents([...]).'}
            </div>
          ) : (
            <div className="tel-catalog__groups">
              {paletteGroups.map(({ group, events }) => (
                <div key={`${group.brand}/${group.tileName ?? ''}@${group.version ?? ''}`}
                     className="tel-catalog__group">
                  <div className="tel-catalog__group-head">
                    <span className="tel-mono">
                      {group.brand}
                      {group.tileName ? ` / ${group.tileName}` : ''}
                    </span>
                    {group.version ? <span className="tel-badge">v{group.version}</span> : null}
                  </div>
                  <div className="tel-catalog__list">
                    {events.map(renderEventCard)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="tel-catalog__section"
                 data-test-id="telemetry-catalog-host">
          <h3 className="tel-catalog__section-title">Built-in Host Events</h3>
          {hostGroups.length === 0 ? (
            <div className="tel-catalog__empty">No built-in host events match the filter.</div>
          ) : (
            <div className="tel-catalog__list">
              {hostGroups.flatMap(({ events }) => events).map(renderEventCard)}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export default markInternalTile(defineComponentSide({
  Component: TelemetryCatalog,
  defaultSettings() {
    return {};
  },
}));
