import { Link, useDiOptional } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { useState, type ReactElement } from 'react';
import { TELEMETRY_QUERY_PARAM, TelemetryStateStore } from '../../src/telemetry/telemetryState';
import '../content/workbenchPage.css';
import '../../src/telemetry/telemetryShared.css';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { TelemetryCatalog } from '../telemetryCatalog/telemetryCatalog.component';
import { TelemetryPipeline } from '../telemetryPipeline/telemetryPipeline.component';
import type { IProjectInfo } from '../workbench/projectInfo';
import { IExplorerSavedQuery, TelemetryExplorer } from './telemetryExplorer';
import { TelemetryHealth } from './telemetryHealth';
import { TELEMETRY_VIEWS, telemetryHref, VIZ_OPTIONS, type ITelemetryLocation, type TTelemetryView } from './telemetryWorkspaceModel';
import { canManageTelemetry } from './activeTelemetryAlerts';
import { SaveQueryToDashboard } from './saveQueryToDashboard';
import { TelemetryAlerts } from './telemetryAlerts';
import { TelemetryDashboards } from './telemetryDashboards';
import './telemetryWorkspace.css';

export interface ITelemetryWorkspaceProps {
  readonly project: IProjectInfo;
  readonly location: ITelemetryLocation;
  readonly search: URLSearchParams;
  readonly section?: 'catalog' | 'events' | 'metrics';
}

function workspaceView(search: URLSearchParams, section: ITelemetryWorkspaceProps['section']): TTelemetryView {
  const view = search.get('view');
  const matched = TELEMETRY_VIEWS.find((item) => item.view === view);
  if (matched) return matched.view;
  if (section === 'catalog') return 'catalog';
  if (section || search.has(TELEMETRY_QUERY_PARAM)) return 'explorer';
  return 'health';
}

function WorkspacePanel({ endpoint, project, location, search, view, section }: ITelemetryWorkspaceProps & {
  readonly endpoint: string;
  readonly view: TTelemetryView;
}): ReactElement {
  const router = useDiOptional(ROUTER_TOKEN);
  const [saveQuery, setSaveQuery] = useState<IExplorerSavedQuery | null>(null);
  const goTo = (href: string): void => TelemetryStateStore.navigate({ href, router });
  const canManage = canManageTelemetry(project);
  if (view === 'catalog') return <TelemetryCatalog />;
  if (view === 'pipeline') return <TelemetryPipeline />;
  if (view === 'alerts') return <TelemetryAlerts endpoint={endpoint}
                                                 location={location}
                                                 search={search}
                                                 canManage={canManage}
                                                 goTo={goTo} />;
  if (view === 'dashboards') return <TelemetryDashboards endpoint={endpoint}
                                                         location={location}
                                                         search={search}
                                                         canManage={canManage}
                                                         goTo={goTo} />;
  if (view === 'explorer') {
    const query = search.get(TELEMETRY_QUERY_PARAM) ?? (section === 'events' ? '' : '| stats count, errors by time(5m)');
    const initialWindow = search.get('window');
    const initialViz = VIZ_OPTIONS.find(({ value }) => value === search.get('viz'))?.value ?? null;
    return (
      <>
        <TelemetryExplorer key={JSON.stringify([query, initialWindow, initialViz])}
                           endpoint={endpoint}
                           initialQuery={query}
                           initialWindow={initialWindow}
                           initialViz={initialViz}
                           onAlert={canManage ? ({ q, window }) => goTo(telemetryHref(location, 'alerts', { alert: 'new', q, window })) : undefined}
                           onDashboard={canManage ? setSaveQuery : undefined} />
        {saveQuery ? <SaveQueryToDashboard endpoint={endpoint}
                                           location={location}
                                           query={saveQuery}
                                           goTo={goTo}
                                           onClose={() => setSaveQuery(null)} /> : null}
      </>
    );
  }
  return <TelemetryHealth endpoint={endpoint}
                          location={location}
                          pages={project.pages} />;
}

export function TelemetryWorkspace(props: ITelemetryWorkspaceProps): ReactElement {
  const { project, location, search, section } = props;
  const endpoint = project.capabilities.telemetry;
  const view = workspaceView(search, section);
  const title = TELEMETRY_VIEWS.find((item) => item.view === view)?.label ?? 'Telemetry';
  return (
    <div className="tel-workspace"
         data-test-id="telemetry-workspace"
         data-telemetry-view={view}>
      <header className="tel-block tel-block--top">
        <div className="tel-head">
          <h1 className="tel-title">{title}</h1>
          {endpoint ? (
            <nav className="tel-nav"
                 aria-label="Telemetry views">
              {TELEMETRY_VIEWS.map(({ view: target, label }) => (
                <Link key={target}
                      className={`tel-nav__link${view === target ? ' tel-nav__link--active' : ''}`}
                      aria-current={view === target ? 'page' : undefined}
                      data-test-id={`telemetry-nav-${target}`}
                      href={telemetryHref(location, target)}>
                  {label}
                </Link>
              ))}
            </nav>
          ) : null}
        </div>
      </header>
      {endpoint ? <WorkspacePanel key={view}
                                  {...props}
                                  endpoint={endpoint}
                                  view={view} /> : (
        <div className="tel-block">
          {project.described ? <p className="tel-card__meta"
                                  data-test-id="telemetry-unavailable">Telemetry is unavailable on this host.</p>
            : <WorkbenchSkeleton variant="telemetry"
                                 label="Loading telemetry"
                                 rows={3} />}
        </div>
      )}
    </div>
  );
}
