import type { ReactElement, ReactNode } from 'react';
import type { IProjectInfo } from '../workbench/projectInfo';
import type { TWorkbenchView } from '../workbench/workbenchAddress';
import { ActiveAlertsProvider, TelemetryAlertBanner, useActiveTelemetryAlerts } from './activeTelemetryAlerts';
import { TelemetryWorkspace } from './telemetryWorkspace';
import type { ITelemetryLocation } from './telemetryWorkspaceModel';

export function TelemetryWorkbenchContent({ view, project, search, location, children }: {
  readonly view: TWorkbenchView;
  readonly project: IProjectInfo;
  readonly search: URLSearchParams;
  readonly location: ITelemetryLocation;
  readonly children: ReactNode;
}): ReactElement {
  // The standalone development adapter exposes the original telemetry routes.
  const supportsMql = project.signedIn?.via !== 'local';
  const contextual = view.view === 'home' || view.view === 'distributions'
    || ((view.view === 'list' || view.view === 'editor') && view.kind === 'pages');
  const endpoint = project.capabilities.telemetry;
  const active = useActiveTelemetryAlerts(contextual && supportsMql ? endpoint : undefined);
  if (view.view === 'telemetry' && supportsMql) {
    return <TelemetryWorkspace project={project}
                               location={location}
                               search={search}
                               section={view.sub} />;
  }
  return (
    <ActiveAlertsProvider alerts={active.alerts}
                          location={location}>
      {view.view === 'home' ? <TelemetryAlertBanner active={active}
                                                    endpoint={endpoint}
                                                    project={project}
                                                    location={location} /> : null}
      {children}
    </ActiveAlertsProvider>
  );
}
