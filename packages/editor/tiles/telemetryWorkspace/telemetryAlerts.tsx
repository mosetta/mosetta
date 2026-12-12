/**
 * @ui-surface workbench.telemetry-alerts — Alert rules, threshold preview, and mute controls
 * @ui-case workbench.telemetry-alerts.rules-and-preview — An alert opened from Explorer can preview its MQL rule and save it
 */
import { Errors } from '@mosetta/core';
import { Link } from '@mosetta/react';
import type { IActiveTelemetryAlert, ITelemetryAlertDefinition, ITelemetryAlertRule } from '@mosetta/telemetry/management';
import { ConfirmDialog } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import { useMemo, useState, type ReactElement } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { alertQueryHref, useActiveTelemetryAlerts } from './activeTelemetryAlerts';
import { TelemetryAlertForm } from './telemetryAlertForm';
import { printableCell, telemetryHref, type ITelemetryLocation } from './telemetryWorkspaceModel';
import { useTelemetryCollection } from './useTelemetryCollection';

const MUTE_DURATION_MS = 60 * 60_000;
const loadRules = (client: TelemetryClient, signal: AbortSignal) => client.alertRules(signal);

interface ITelemetryAlertsProps {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly search: URLSearchParams;
  readonly canManage: boolean;
  readonly goTo: (href: string) => void;
}

function AlertRuleCard({ rule, alert, location, canManage, frozen, onSave: save, onRemove }: {
  readonly rule: ITelemetryAlertRule;
  readonly alert?: IActiveTelemetryAlert;
  readonly location: ITelemetryLocation;
  readonly canManage: boolean;
  readonly frozen: boolean;
  readonly onSave: (id: string, patch: Partial<ITelemetryAlertDefinition>) => void;
  readonly onRemove: (rule: ITelemetryAlertRule) => void;
}): ReactElement {
  const isMuted = Boolean(rule.mutedUntilMs && rule.mutedUntilMs > Date.now());
  return (
    <li className="wb-card"
        data-test-id="telemetry-alert-rule"
        data-alert-rule={rule.id}>
      <div className="wb-card__top">
        <strong className="wb-card__title">{rule.name}</strong>
        <span className={`tel-badge${alert ? ' tel-badge--error' : ''}`}>
          {isMuted ? 'Muted' : rule.enabled ? (alert ? 'Active' : 'Enabled') : 'Disabled'}
        </span>
      </div>
      <p className="wb-card__lead">{rule.metric} {rule.operator} {rule.threshold}{`\u00A0· ${rule.window}`}</p>
      {alert ? <Link className="tel-btn"
                     href={alertQueryHref(location, alert)}>
        Inspect current value {printableCell(alert.value)}
      </Link> : null}
      {canManage ? (
        <div className="tel-workspace__toolbar">
          <Link className="tel-btn"
                href={telemetryHref(location, 'alerts', { alert: rule.id })}>Edit</Link>
          <button type="button"
                  className="tel-btn"
                  disabled={frozen}
                  onClick={() => save(rule.id, { enabled: !rule.enabled })}>{rule.enabled ? 'Disable' : 'Enable'}</button>
          <button type="button"
                  className="tel-btn"
                  disabled={frozen || !rule.enabled}
                  onClick={() => save(rule.id, { mutedUntilMs: isMuted ? null : Date.now() + MUTE_DURATION_MS })}>
            {isMuted ? 'Unmute' : 'Mute for 1h'}
          </button>
          <button type="button"
                  className="tel-btn wb-button--danger-muted"
                  disabled={frozen}
                  onClick={() => onRemove(rule)}>Delete</button>
        </div>
      ) : null}
    </li>
  );
}

function AlertRules({ endpoint, location, canManage, rules, refresh }: {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly canManage: boolean;
  readonly rules: ReturnType<typeof useTelemetryCollection<ITelemetryAlertRule>>;
  readonly refresh: () => void;
}): ReactElement {
  const active = useActiveTelemetryAlerts(endpoint);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<ITelemetryAlertRule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const frozen = busy || rules.loading;
  const byRule = useMemo(() => new Map(active.alerts.map((alert) => [alert.rule.id, alert])), [active.alerts]);
  const mutate = async (operation: (client: TelemetryClient) => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await operation(new TelemetryClient(endpoint));
      setRemoving(null);
      refresh();
      active.refresh();
    } catch (reason) {
      setError(Errors.toError(reason).message);
    } finally {
      setBusy(false);
    }
  };
  const save = (id: string, patch: Partial<ITelemetryAlertDefinition>): void => {
    void mutate((client) => client.saveAlert(patch, id));
  };

  return (
    <section className="tel-block"
             data-test-id="telemetry-alerts"
             aria-busy={frozen}>
      <div className="tel-card__head">
        <h2 className="tel-card__title">Alert rules</h2>
        {canManage ? <Link className="tel-btn tel-btn--active"
                           data-test-id="telemetry-alert-new"
                           href={telemetryHref(location, 'alerts', { alert: 'new' })}>New alert</Link> : null}
      </div>
      {(rules.error || (error && !removing)) ? <p className="tel-error"
                                                  role="alert">{rules.error ?? error}</p> : null}
      {rules.loading ? <WorkbenchSkeleton variant="telemetry"
                                          label="Loading alert rules"
                                          rows={3} /> : null}
      <ul className="wb-cards"
          data-frozen={frozen || undefined}>
        {rules.items.map((rule) => {
          const alert = byRule.get(rule.id);
          return <AlertRuleCard key={rule.id}
                                rule={rule}
                                alert={alert}
                                location={location}
                                canManage={canManage}
                                frozen={frozen}
                                onSave={save}
                                onRemove={setRemoving} />;
        })}
      </ul>
      {active.error && !rules.error ? <p className="tel-card__meta">Active alerts could not be loaded.</p> : null}
      <ConfirmDialog open={removing !== null}
                     title="Delete alert"
                     description={removing?.name}
                     confirmLabel="Delete alert"
                     testId="telemetry-alert-delete"
                     busy={busy}
                     error={error}
                     onCancel={() => {
                       setRemoving(null); setError(null);
                     }}
                     onConfirm={() => {
                       if (removing) void mutate((client) => client.deleteAlert(removing.id));
                     }} />
    </section>
  );
}

export function TelemetryAlerts(props: ITelemetryAlertsProps): ReactElement {
  const { endpoint, search, canManage, location, goTo } = props;
  const rules = useTelemetryCollection(endpoint, loadRules);
  const id = search.get('alert');
  const rule = rules.items.find((item) => item.id === id);
  if (canManage && (id === 'new' || rule)) {
    return (
      <TelemetryAlertForm key={id}
                          endpoint={endpoint}
                          location={location}
                          rule={rule}
                          preset={search.get('q')}
                          window={search.get('window')}
                          onSaved={() => {
                            rules.refresh();
                            goTo(telemetryHref(location, 'alerts'));
                          }} />
    );
  }
  return <AlertRules {...props}
                     rules={rules}
                     refresh={rules.refresh} />;
}
