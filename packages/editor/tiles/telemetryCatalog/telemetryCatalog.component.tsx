/**
 * @ui-surface workbench.telemetry-catalog — Telemetry event catalog explorer
 * @ui-case workbench.telemetry-catalog.browse-and-filter — Event schema catalog loads palette and host event groups, filters by search text, and surfaces fetch errors
 */
import { Errors } from '@mosetta/core';
import { defineComponentSide, useIsPreviewMode, useRoute } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { PREVIEW_TELEMETRY_CATALOG } from '../../src/telemetry/telemetryPreviewData';
import { telemetryStateStore, useTelemetryQueryState } from '../../src/telemetry/telemetryState';
import { CatalogEventCard, TelemetryCatalogHelper, type IFilteredCatalogGroup } from './catalogEventCard';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ICatalogGroupsSectionProps {
  readonly groups: readonly IFilteredCatalogGroup[];
  readonly needle: string;
  readonly base: string;
  readonly scopeId: string;
  readonly withActiveTime: (baseQuery: string) => string;
}

function PaletteGroupsSection({
  groups,
  needle,
  base,
  scopeId,
  withActiveTime,
}: ICatalogGroupsSectionProps): ReactElement {
  return (
    <section className="tel-catalog__section"
             data-test-id="telemetry-catalog-palettes">
      <h3 className="tel-catalog__section-title">Connected Palettes</h3>
      {groups.length === 0 ? (
        <div className="tel-catalog__empty">
          {needle
            ? 'No connected palette events match the filter.'
            : 'No connected palettes declare custom events yet. Add a <tile>.events.ts file or mosetta.telemetryEvents entry in package.json using TelemetrySchemaValidator.defineEvent() and TelemetrySchemaValidator.defineEvents([...]).'}
        </div>
      ) : (
        <div className="tel-catalog__groups">
          {groups.map(({ group, events }) => (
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
                {events.map((ev) => (
                  <CatalogEventCard key={ev.name}
                                    event={ev}
                                    base={base}
                                    scopeId={scopeId}
                                    withActiveTime={withActiveTime} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function HostGroupsSection({
  groups,
  base,
  scopeId,
  withActiveTime,
}: Omit<ICatalogGroupsSectionProps, 'needle'>): ReactElement {
  return (
    <section className="tel-catalog__section"
             data-test-id="telemetry-catalog-host">
      <h3 className="tel-catalog__section-title">Built-in Host Events</h3>
      {groups.length === 0 ? (
        <div className="tel-catalog__empty">No built-in host events match the filter.</div>
      ) : (
        <div className="tel-catalog__list">
          {groups.flatMap(({ events }) => events).map((ev) => (
            <CatalogEventCard key={ev.name}
                              event={ev}
                              base={base}
                              scopeId={scopeId}
                              withActiveTime={withActiveTime} />
          ))}
        </div>
      )}
    </section>
  );
}

function formatCatalogSummary(catalog: IProjectTelemetryCatalog | null, loading: boolean): string {
  if (loading && !catalog) return '';
  const totalPaletteEvents = (catalog?.groups ?? [])
    .filter((g) => g.source === 'palette')
    .reduce((sum, g) => sum + g.events.length, 0);
  return `${catalog?.events.length ?? 0} total events\u00A0· ${totalPaletteEvents} from connected palettes\u00A0· schema #${catalog?.schemaHash ?? '—'}`;
}

export function TelemetryCatalog(): ReactElement | null {
  const preview = useIsPreviewMode();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const scopeId = useSelectedScope();
  const { q, rev } = useTelemetryQueryState();
  const activeTime = TelemetryTimeRangeParser.extractQueryTimeRange(q);
  const withActiveTime = (baseQuery: string): string => (
    activeTime && activeTime !== 'custom' ? TelemetryTimeRangeParser.setQueryTimeRange(baseQuery, activeTime) : baseQuery
  );
  const [catalog, setCatalog] = useState<IProjectTelemetryCatalog | null>(() => (preview ? PREVIEW_TELEMETRY_CATALOG : null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry/catalog');
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);

  useEffect(() => {
    if (preview || !endpoint) return undefined;
    const ctrl = new AbortController();
    const done = telemetryStateStore.beginFetch();
    const client = new TelemetryClient(endpoint);
    setLoading(true);
    setError(null);
    client.fetchSchema(ctrl.signal)
      .then((data) => {
        setCatalog(data);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(Errors.toError(err).message || 'Failed to load telemetry event catalog');
        setLoading(false);
      })
      .finally(() => {
        done();
      });
    return () => {
      ctrl.abort();
      done();
    };
  }, [preview, endpoint, rev]);

  const effectiveCatalog = preview ? PREVIEW_TELEMETRY_CATALOG : catalog;
  const needle = search.trim().toLowerCase();
  const { paletteGroups, hostGroups } = useMemo(
    () => TelemetryCatalogHelper.partitionGroups(effectiveCatalog?.groups ?? [], needle),
    [effectiveCatalog, needle],
  );

  if (!preview && !endpoint) return null;

  return (
    <div className="tel-block"
         data-test-id="telemetry-catalog">
      {error ? <div className="tel-error">{error}</div> : null}

      <div className="tel-card">
        <div className="tel-card__head">
          <div>
            <h2 className="tel-card__title">Event Schema Catalog</h2>
            <div className="tel-card__meta">{formatCatalogSummary(effectiveCatalog, !preview && loading)}</div>
          </div>
          <input className="tel-catalog__search"
                 type="search"
                 aria-label="Filter catalog"
                 data-test-id="telemetry-catalog-filter"
                 placeholder="Filter by event, field, enum, or palette…"
                 value={search}
                 onChange={(e) => setSearch(e.target.value)} />
        </div>

        {!preview && loading && !effectiveCatalog ? (
          <WorkbenchSkeleton variant="telemetry"
                             label="Loading declared schemas"
                             rows={4} />
        ) : (
          <>
            <PaletteGroupsSection groups={paletteGroups}
                                  needle={needle}
                                  base={base}
                                  scopeId={scopeId}
                                  withActiveTime={withActiveTime} />

            <HostGroupsSection groups={hostGroups}
                               base={base}
                               scopeId={scopeId}
                               withActiveTime={withActiveTime} />
          </>
        )}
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
