/**
 * @ui-surface workbench.telemetry-dashboards — MQL dashboards, widgets, and dashboard editor
 * @ui-case workbench.telemetry-dashboards.widget-batch — Opening a six-widget dashboard runs one batch POST and renders the four visualization types
 */
import { Link } from '@mosetta/react';
import type { ITelemetryDashboard, ITelemetryDashboardDefinition, ITelemetryDashboardWidget } from '@mosetta/telemetry/management';
import { useMemo, useState, type ReactElement } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import type { TMqlResult } from '../../src/telemetry/telemetryClient';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { DatasetVisualization, DatasetWarnings } from './datasetView';
import { DashboardForm } from './telemetryDashboardForm';
import { newTelemetryWidget, TELEMETRY_DASHBOARD_PRESETS } from './telemetryDashboardPresets';
import { TelemetryWindow } from './telemetryWindow';
import { telemetryHref, telemetryWindowBounds, VIZ_OPTIONS, type ITelemetryLocation, type TWorkspaceWindow } from './telemetryWorkspaceModel';
import { useMqlBatch } from './useMqlBatch';
import { useTelemetryCollection } from './useTelemetryCollection';

export const loadDashboards = (client: TelemetryClient, signal: AbortSignal): Promise<readonly ITelemetryDashboard[]> => client.dashboards(signal);

interface IDashboardsProps {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly search: URLSearchParams;
  readonly canManage: boolean;
  readonly goTo: (href: string) => void;
}

function DashboardWidget({ widget, entry, location, window }: {
  readonly widget: ITelemetryDashboardWidget;
  readonly entry: TMqlResult | undefined;
  readonly location: ITelemetryLocation;
  readonly window: TWorkspaceWindow;
}): ReactElement {
  const { dataset, error } = entry ?? {};
  const href = telemetryHref(location, 'explorer', { q: widget.query, window, viz: widget.viz });
  return (
    <article className="tel-card"
             data-test-id="telemetry-dashboard-widget"
             data-widget={widget.id}
             data-widget-view={widget.viz}
             data-span={widget.span ?? 1}>
      <div className="tel-card__head">
        <h3 className="tel-card__title">
          <Link className="tel-workspace__widget-link"
                data-test-id="telemetry-dashboard-widget-query"
                href={href}
                data-tooltip="Open this widget’s query in Explorer">{widget.title}</Link>
        </h3>
        <Link className="tel-btn"
              href={href}>Open in Explorer</Link>
      </div>
      {error ? <p className="tel-error"
                  role="alert">{error.message}</p> : null}
      {dataset ? <DatasetWarnings dataset={dataset} /> : null}
      {dataset ? <DatasetVisualization dataset={dataset}
                                       viz={widget.viz}
                                       compactGraphics /> : null}
    </article>
  );
}

function DashboardView({ endpoint, location, dashboard, canManage, edit }: {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly dashboard: ITelemetryDashboardDefinition;
  readonly canManage: boolean;
  readonly edit: string;
}): ReactElement {
  const [window, setWindow] = useState<TWorkspaceWindow>('1h');
  const [now, setNow] = useState(Date.now);
  const { widgets } = dashboard;
  const queries = useMemo(() => {
    const bounds = telemetryWindowBounds(window, now);
    return widgets.map(({ id, query }) => ({ id, q: query, ...bounds }));
  }, [window, now, widgets]);
  const result = useMqlBatch(endpoint, queries);
  return (
    <section className="tel-block"
             data-test-id="telemetry-dashboard-view"
             data-dashboard={dashboard.slug}
             aria-busy={result.loading}>
      <Link className="wb-back"
            href={telemetryHref(location, 'dashboards')}>All dashboards</Link>
      <div className="tel-card__head">
        <div>
          <h2 className="wb-page__heading">{dashboard.title}</h2>
          {dashboard.description ? <p className="wb-page__intro">{dashboard.description}</p> : null}
        </div>
        <div className="tel-workspace__toolbar">
          <TelemetryWindow value={window}
                           recentOnly
                           onChange={(value) => {
                             setWindow(value);
                             setNow(Date.now());
                           }} />
          <button type="button"
                  className="tel-btn"
                  onClick={() => setNow(Date.now())}>Refresh</button>
          {canManage ? <Link className="tel-btn"
                             href={telemetryHref(location, 'dashboards', { edit })}>
            {edit.startsWith('preset-') ? 'Use preset' : 'Edit dashboard'}
          </Link> : null}
        </div>
      </div>
      {result.loading ? <WorkbenchSkeleton variant="telemetry"
                                           label="Loading dashboard widgets"
                                           rows={6} /> : null}
      {result.error ? <p className="tel-error"
                         role="alert">{result.error}</p> : null}
      {widgets.length === 0 ? <p className="tel-empty">This dashboard has no widgets.</p> : null}
      {!result.loading && !result.error ? (
        <div className="tel-workspace__dashboard-grid">
          {widgets.map((widget) => <DashboardWidget key={widget.id}
                                                    widget={widget}
                                                    entry={result.results.find(({ id }) => id === widget.id)}
                                                    location={location}
                                                    window={window} />)}
        </div>
      ) : null}
    </section>
  );
}

function DashboardCards({ location, rows }: {
  readonly location: ITelemetryLocation;
  readonly rows: readonly { readonly id: string; readonly definition: ITelemetryDashboardDefinition }[];
}): ReactElement {
  return (
    <ul className="wb-cards">
      {rows.map(({ id, definition }) => (
        <li key={id}
            className="wb-card"
            data-test-id="telemetry-dashboard-card">
          <div className="wb-card__top">
            <Link className="wb-card__title"
                  href={telemetryHref(location, 'dashboards', { dashboard: id })}>{definition.title}</Link>
          </div>
          {definition.description ? <p className="wb-card__lead">{definition.description}</p> : null}
          <span className="tel-card__meta">{`${definition.widgets.length}\u00A0${definition.widgets.length === 1 ? 'widget' : 'widgets'}`}</span>
        </li>
      ))}
    </ul>
  );
}

const PRESETS = TELEMETRY_DASHBOARD_PRESETS.map((definition) => ({ id: `preset-${definition.slug}`, definition }));

function DashboardList({ location, canManage, collection }: Pick<IDashboardsProps, 'location' | 'canManage'> & {
  readonly collection: ReturnType<typeof useTelemetryCollection<ITelemetryDashboard>>;
}): ReactElement {
  return (
    <section className="tel-block"
             data-test-id="telemetry-dashboards"
             aria-busy={collection.loading}>
      <div className="tel-card__head">
        <h2 className="tel-card__title">Saved dashboards</h2>
        {canManage ? <Link className="tel-btn tel-btn--active"
                           data-test-id="telemetry-dashboard-new"
                           href={telemetryHref(location, 'dashboards', { edit: 'new' })}>New dashboard</Link> : null}
      </div>
      {collection.error ? <p className="tel-error"
                             role="alert">{collection.error}</p> : null}
      {collection.loading ? <WorkbenchSkeleton variant="telemetry"
                                               label="Loading dashboards"
                                               rows={3} /> : null}
      {!collection.loading && !collection.error && collection.items.length === 0 ? (
        <p className="tel-card__meta">Create a dashboard or start with a preset.</p>
      ) : null}
      <DashboardCards location={location}
                      rows={collection.items.map((definition) => ({ id: definition.id, definition }))} />
      <section className="wb-section">
        <h2 className="wb-section__title">Presets</h2>
        <DashboardCards location={location}
                        rows={PRESETS} />
      </section>
    </section>
  );
}

function draftWithQuery(search: URLSearchParams): ITelemetryDashboardDefinition | undefined {
  const q = search.get('q');
  if (q === null) return undefined;
  const viz = VIZ_OPTIONS.find(({ value }) => value === search.get('viz'))?.value ?? 'table';
  return { title: '', slug: '', description: '', widgets: [newTelemetryWidget({ q, viz }, search.get('title') ?? undefined)] };
}

export function TelemetryDashboards({ endpoint, location, search, canManage, goTo }: IDashboardsProps): ReactElement {
  const collection = useTelemetryCollection(endpoint, loadDashboards);
  const selected = search.get('dashboard');
  const edit = search.get('edit');
  const active = selected ?? edit;
  const saved = collection.items.find(({ id }) => id === active);
  const preset = PRESETS.find(({ id }) => id === active)?.definition;
  const definition = saved ?? preset;

  if (canManage && edit && (edit === 'new' || definition)) {
    const draft = definition ?? draftWithQuery(search);
    return <DashboardForm key={edit}
                          endpoint={endpoint}
                          location={location}
                          draft={draft}
                          id={saved?.id}
                          updatedAtMs={saved?.updatedAtMs}
                          goTo={(href) => {
                            collection.refresh(); goTo(href);
                          }} />;
  }
  if (selected && definition) {
    return <DashboardView key={selected}
                          endpoint={endpoint}
                          location={location}
                          dashboard={definition}
                          edit={selected}
                          canManage={canManage} />;
  }
  return <DashboardList location={location}
                        canManage={canManage}
                        collection={collection} />;
}
