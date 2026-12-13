import type { ReactElement, ReactNode } from 'react';
import { telemetryEndpoint, type IProjectInfo } from '../workbench/projectInfo';
import type { TWorkbenchView } from '../workbench/workbenchAddress';
import { ActiveAlertsProvider, TelemetryAlertBanner, useActiveTelemetryAlerts } from './activeTelemetryAlerts';
import type { ITelemetryLocation } from './telemetryWorkspaceModel';

export function TelemetryWorkbenchContent({ view, project, location, children }: {
  readonly view: TWorkbenchView;
  readonly project: IProjectInfo;
  readonly location: ITelemetryLocation;
  readonly children: ReactNode;
}): ReactElement {
  // The standalone development adapter exposes the original telemetry routes.
  const supportsMql = project.signedIn?.via !== 'local';
  const contextual = view.view === 'home' || view.view === 'distributions'
    || ((view.view === 'list' || view.view === 'editor') && view.kind === 'pages');
  const endpoint = telemetryEndpoint(project, location.base);
  const active = useActiveTelemetryAlerts(contextual && supportsMql ? endpoint : undefined);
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
