/**
 * @ui-surface workbench.telemetry-alert-badges — Contextual alerts on Home, Pages, Canvas, and palette versions
 * @ui-case workbench.telemetry-alert-badges.active-and-muted — A shared project read provides contextual alerts and refreshes after a mute
 */
import { Errors } from '@mosetta/core';
import { Link } from '@mosetta/react';
import { ProvidedContext } from '@mosetta/react/internal';
import { TELEMETRY_MANAGE_PERMISSION } from '@mosetta/telemetry/management';
import type { IActiveTelemetryAlert } from '@mosetta/telemetry/management';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import type { IProjectInfo } from '../workbench/projectInfo';
import { canvasHref, printableCell, telemetryHref, type ITelemetryLocation } from './telemetryWorkspaceModel';

const MUTE_DURATION_MS = 60 * 60_000;
const ALERT_REFRESH_MS = 60_000;
const EMPTY_ALERTS: readonly IActiveTelemetryAlert[] = [];

export interface IActiveTelemetryState {
  readonly alerts: readonly IActiveTelemetryAlert[];
  readonly loading: boolean;
  readonly refresh: () => void;
  readonly error: string | null;
}

export function canManageTelemetry(project: IProjectInfo): boolean {
  return project.may?.some(({ permission, scopeId }) => scopeId === '*'
    && (permission === '*' || permission === TELEMETRY_MANAGE_PERMISSION || permission === 'content.edit')) ?? false;
}

export function useActiveTelemetryAlerts(endpoint?: string): IActiveTelemetryState {
  const [snapshot, setSnapshot] = useState<{ endpoint: string; alerts: readonly IActiveTelemetryAlert[]; error: string | null } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!endpoint) return undefined;
    const client = new TelemetryClient(endpoint);
    const ctrl = new AbortController();
    let fetching = false;
    const refresh = (): void => {
      if (fetching || ctrl.signal.aborted) return;
      fetching = true;
      void client.activeAlerts(ctrl.signal).then(
        (alerts) => {
          if (!ctrl.signal.aborted) setSnapshot({ endpoint, alerts, error: null });
        },
        (error: unknown) => {
          if (!ctrl.signal.aborted) setSnapshot({ endpoint, alerts: EMPTY_ALERTS, error: Errors.toError(error).message });
        },
      ).finally(() => {
        fetching = false;
      });
    };
    refresh();
    const timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, ALERT_REFRESH_MS);
    return () => {
      ctrl.abort(); clearInterval(timer);
    };
  }, [endpoint, revision]);
  const current = endpoint && snapshot?.endpoint === endpoint ? snapshot : null;
  return {
    alerts: current?.alerts ?? EMPTY_ALERTS,
    error: current?.error ?? null,
    loading: Boolean(endpoint && !current),
    refresh: () => setRevision((value) => value + 1),
  };
}

class AlertIndex {
  private readonly paths = new Map<string, IActiveTelemetryAlert>();

  private readonly pages = new Map<string, IActiveTelemetryAlert>();

  private readonly nodes = new Map<string, IActiveTelemetryAlert[]>();

  private readonly palettes = new Map<string, IActiveTelemetryAlert>();

  constructor(alerts: readonly IActiveTelemetryAlert[]) {
    const ordered = [...alerts].sort((a, b) => Number(a.rule.severity !== b.rule.severity)
      * (a.rule.severity === 'critical' ? -1 : 1) || b.value - a.value);
    for (const alert of ordered) {
      const { route, pageId, nodeId, tileBrand, tileVersion } = alert;
      if (route && !this.paths.has(route)) this.paths.set(route, alert);
      if (pageId && !this.pages.has(pageId)) this.pages.set(pageId, alert);
      if (tileBrand && tileVersion) {
        const key = `${tileBrand}@${tileVersion}`;
        if (!this.palettes.has(key)) this.palettes.set(key, alert);
      }
      if (nodeId) {
        const found = this.nodes.get(nodeId);
        if (found) found.push(alert);
        else this.nodes.set(nodeId, [alert]);
      }
    }
  }

  page(name: string, route: string): IActiveTelemetryAlert | undefined {
    return this.pages.get(name) ?? this.paths.get(route);
  }

  node(id: string, name: string | null, route?: string): IActiveTelemetryAlert | undefined {
    return this.nodes.get(id)?.find((item) => item.pageId ? item.pageId === name : !item.route || item.route === route);
  }

  palette(brand: string, version: string): IActiveTelemetryAlert | undefined {
    return this.palettes.get(`${brand}@${version}`);
  }
}

interface IActiveAlertsContext {
  readonly index: AlertIndex;
  readonly location: ITelemetryLocation;
}

const ALERTS_CONTEXT = Symbol.for('mosetta.workbench.telemetryAlertsContext');
const contextHost = globalThis as Record<symbol, ProvidedContext<IActiveAlertsContext> | undefined>;
const ActiveAlertsContext = (contextHost[ALERTS_CONTEXT] ??= new ProvidedContext<IActiveAlertsContext>('workbenchTelemetryAlerts'));

export function ActiveAlertsProvider({ alerts, location, children }: {
  readonly alerts: readonly IActiveTelemetryAlert[];
  readonly location: ITelemetryLocation;
  readonly children: React.ReactNode;
}): ReactElement {
  const { base, scopeId } = location;
  const value = useMemo(() => ({ location: { base, scopeId }, index: new AlertIndex(alerts) }), [base, scopeId, alerts]);
  return <ActiveAlertsContext.Provide value={value}>{children}</ActiveAlertsContext.Provide>;
}

type TBadgeTarget
  = | { readonly page: string; readonly pattern: string }
  | { readonly nodeId: string; readonly page: string | null; readonly pattern?: string }
  | { readonly palette: string; readonly version: string };

export function alertQueryHref(location: ITelemetryLocation, alert: IActiveTelemetryAlert): string {
  return telemetryHref(location, 'explorer', { q: alert.query, window: alert.rule.window });
}

export function TelemetryAlertBadge({ target, testId }: { readonly target: TBadgeTarget; readonly testId: string }): ReactElement | null {
  const held = ActiveAlertsContext.useOptional();
  if (!held) return null;
  const { index, location } = held;
  const alert = 'palette' in target ? index.palette(target.palette, target.version)
    : 'nodeId' in target ? index.node(target.nodeId, target.page, target.pattern)
      : index.page(target.page, target.pattern);
  if (!alert) return null;
  const summary = `${alert.rule.name} (${printableCell(alert.value)} over ${alert.rule.window})`;
  return (
    <Link href={alertQueryHref(location, alert)}
          className="tel-alert-badge"
          data-test-id={testId}
          data-severity={alert.rule.severity}
          data-tooltip={`${summary} — open in Query Explorer`}
          aria-label={`Review alert: ${summary}`}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}>
      {printableCell(alert.value)}
      <span className="tel-alert-badge__marker"
            aria-hidden="true">!</span>
    </Link>
  );
}

export function TelemetryAlertBanner({ active, endpoint, project, location }: {
  readonly active: IActiveTelemetryState;
  readonly endpoint?: string;
  readonly project: IProjectInfo;
  readonly location: ITelemetryLocation;
}): ReactElement | null {
  const [muting, setMuting] = useState(false);
  const [muted, setMuted] = useState<{ id: string; until: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alerts = active.alerts.filter(({ rule }) => muted?.id !== rule.id || muted.until <= Date.now());
  const alert = alerts.find((item) => item.rule.severity === 'critical') ?? alerts[0];
  if (!endpoint || !alert) return null;
  const canvas = canvasHref(location, project.pages, {
    pageId: alert.pageId ?? '', route: alert.route ?? '', nodeId: alert.nodeId ?? '',
  });
  const mute = async (): Promise<void> => {
    setMuting(true);
    setError(null);
    const until = Date.now() + MUTE_DURATION_MS;
    try {
      await new TelemetryClient(endpoint).saveAlert({ mutedUntilMs: until }, alert.rule.id);
      setMuted({ id: alert.rule.id, until });
      active.refresh();
    } catch (reason) {
      setError(Errors.toError(reason).message);
    } finally {
      setMuting(false);
    }
  };

  return (
    <aside className="tel-alert-banner"
           aria-busy={muting}
           data-test-id="telemetry-alert-banner">
      <div>
        <strong>{alert.rule.name}</strong>
        <p>{`${printableCell(alert.value)} over ${alert.rule.window}`}
          {alerts.length > 1 ? `\u00A0· ${alerts.length}\u00A0active alerts` : ''}</p>
        {error ? <p role="alert">{error}</p> : null}
      </div>
      <div className="tel-workspace__toolbar">
        {canvas ? <Link className="tel-btn"
                        href={canvas}>{alert.nodeId ? 'Open block in Canvas' : 'Open page in Canvas'}</Link> : null}
        <Link className="tel-btn"
              href={alertQueryHref(location, alert)}>Open query</Link>
        {alerts.length > 1 ? <Link className="tel-btn"
                                   href={telemetryHref(location, 'alerts')}>All alerts</Link> : null}
        {canManageTelemetry(project) ? (
          <button type="button"
                  className="tel-btn"
                  disabled={muting}
                  data-test-id="telemetry-alert-banner-mute"
                  onClick={() => void mute()}>Mute for 1h</button>
        ) : null}
      </div>
    </aside>
  );
}
