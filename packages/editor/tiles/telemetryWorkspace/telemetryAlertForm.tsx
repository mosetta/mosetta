import { Errors } from '@mosetta/core';
import { Link } from '@mosetta/react';
import type {
  ITelemetryAlertDefinition, ITelemetryAlertRule,
  TTelemetryAlertOperator, TTelemetryAlertSeverity, TTelemetryAlertTarget,
} from '@mosetta/telemetry/management';
import { QUERY_MAX_LENGTH, TelemetryQueryParser, type ITelemetryMqlBatchItem } from '@mosetta/telemetry/query';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { useState, type ReactElement } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { AlertPreview, PreviewAlertButton } from './telemetryAlertPreview';
import {
  telemetryHref, windowOf, type ITelemetryLocation,
} from './telemetryWorkspaceModel';
import { TelemetryWindow } from './telemetryWindow';

const OPERATORS = [
  { value: '>', label: 'Greater than' },
  { value: '>=', label: 'At least' },
  { value: '<', label: 'Less than' },
  { value: '<=', label: 'At most' },
  { value: 'delta_pct_lt', label: 'Change % is less than' },
  { value: 'delta_pct_gt', label: 'Change % is greater than' },
] as const satisfies readonly { readonly value: TTelemetryAlertOperator; readonly label: string }[];

const TARGETS = [
  { value: 'site', label: 'Site' },
  { value: 'route', label: 'Page route' },
  { value: 'tile', label: 'Block' },
  { value: 'palette', label: 'Palette version' },
] as const satisfies readonly { readonly value: TTelemetryAlertTarget; readonly label: string }[];

const EMPTY_RULE: ITelemetryAlertDefinition = {
  name: '', enabled: true, severity: 'warn', query: '| stats errors', metric: 'errors',
  operator: '>=', threshold: 5, window: '1h', targetKind: 'site', targetRef: '', mutedUntilMs: null,
};

function queryDraft(rule: ITelemetryAlertRule | undefined, q: string | null, window: string | null): ITelemetryAlertDefinition {
  if (rule) return rule;
  if (q === null) return EMPTY_RULE;
  const parsed = TelemetryQueryParser.parse(q);
  const metric = parsed.ok ? parsed.query.aggregate?.metrics[0]?.alias : undefined;
  return { ...EMPTY_RULE, query: q, metric: metric ?? '', window: windowOf(window) };
}

function AlertThresholdFields({ draft, aliases, threshold, onThreshold, onChange }: {
  readonly draft: ITelemetryAlertDefinition;
  readonly aliases: readonly string[];
  readonly threshold: string;
  readonly onThreshold: (value: string) => void;
  readonly onChange: (patch: Partial<ITelemetryAlertDefinition>) => void;
}): ReactElement {
  return (
    <div className="tel-workspace__fields">
      <label>Metric
        <Select value={draft.metric}
                options={aliases.map((value) => ({ value, label: value }))}
                placeholder="Choose an aggregate"
                ariaLabel="Alert metric"
                testId="telemetry-alert-metric"
                onChange={(metric) => onChange({ metric })} />
      </label>
      <label>Operator
        <Select value={draft.operator}
                options={OPERATORS}
                ariaLabel="Alert operator"
                testId="telemetry-alert-operator"
                onChange={(operator) => onChange({ operator: operator as TTelemetryAlertOperator })} />
      </label>
      <label>Threshold
        <input type="number"
               step="any"
               className="tel-bar__input"
               data-test-id="telemetry-alert-threshold"
               required
               value={threshold}
               onChange={(event) => onThreshold(event.target.value)} />
      </label>
      <label>Severity
        <Select value={draft.severity}
                ariaLabel="Alert severity"
                options={[{ value: 'warn', label: 'Warning' }, { value: 'critical', label: 'Critical' }]}
                onChange={(severity) => onChange({ severity: severity as TTelemetryAlertSeverity })} />
      </label>
    </div>
  );
}

function AlertTargetFields({ draft, onChange }: {
  readonly draft: ITelemetryAlertDefinition;
  readonly onChange: (patch: Partial<ITelemetryAlertDefinition>) => void;
}): ReactElement {
  const placeholder = draft.targetKind === 'route' ? '/checkout'
    : draft.targetKind === 'tile' ? 'Node ID or @scope/palette/tile@1.2.3' : '@scope/palette@1.2.3';
  return (
    <>
      <div className="tel-workspace__fields">
        <label>Target
          <Select value={draft.targetKind}
                  options={TARGETS}
                  ariaLabel="Alert target"
                  onChange={(targetKind) => onChange({ targetKind: targetKind as TTelemetryAlertTarget, targetRef: '' })} />
        </label>
        {draft.targetKind !== 'site' ? (
          <label>Target reference
            <input className="tel-bar__input"
                   placeholder={placeholder}
                   maxLength={256}
                   data-test-id="telemetry-alert-target-ref"
                   value={draft.targetRef}
                   onChange={(event) => onChange({ targetRef: event.target.value })} />
            <small className="tel-card__meta">Leave blank to use the dimensions in the query results.</small>
          </label>
        ) : null}
      </div>
      <TelemetryWindow value={windowOf(draft.window)}
                       onChange={(value) => onChange({ window: value })} />
      <label className="tel-workspace__check">
        <input type="checkbox"
               checked={draft.enabled}
               onChange={(event) => onChange({ enabled: event.target.checked })} />
        Enabled
      </label>
    </>
  );
}

function AlertQueryFields({ draft, aliases, parsed, requiresCompare, onChange }: {
  readonly draft: ITelemetryAlertDefinition;
  readonly aliases: readonly string[];
  readonly parsed: ReturnType<typeof TelemetryQueryParser.parse>;
  readonly requiresCompare: boolean;
  readonly onChange: (patch: Partial<ITelemetryAlertDefinition>) => void;
}): ReactElement {
  return (
    <>
      <label>Name
        <input className="tel-bar__input"
               required
               maxLength={120}
               value={draft.name}
               data-test-id="telemetry-alert-name"
               onChange={(event) => onChange({ name: event.target.value })} />
      </label>
      <label>MQL query
        <input className="tel-bar__input"
               required
               maxLength={QUERY_MAX_LENGTH}
               value={draft.query}
               data-test-id="telemetry-alert-query"
               onChange={(event) => {
                 const query = event.target.value;
                 const next = TelemetryQueryParser.parse(query);
                 const metrics = next.ok ? next.query.aggregate?.metrics : undefined;
                 const metric = metrics?.some(({ alias }) => alias === draft.metric) ? draft.metric : metrics?.[0]?.alias ?? '';
                 onChange({ query, metric });
               }} />
      </label>
      {!parsed.ok ? <p className="tel-bar__error">{parsed.error}</p> : null}
      {parsed.ok && !aliases.length ? <p className="tel-card__meta">Use a query with an aggregate metric.</p> : null}
      {requiresCompare ? <p className="tel-card__meta">The percent-change operator requires a compare pipe.</p> : null}
    </>
  );
}

export function TelemetryAlertForm({ endpoint, location, rule, preset, window, onSaved }: {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly rule?: ITelemetryAlertRule;
  readonly preset: string | null;
  readonly window: string | null;
  readonly onSaved: () => void;
}): ReactElement {
  const [draft, setDraft] = useState(() => queryDraft(rule, preset, window));
  const [threshold, setThreshold] = useState(() => String(draft.threshold));
  const [preview, setPreview] = useState<ITelemetryMqlBatchItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = TelemetryQueryParser.parse(draft.query);
  const aliases = parsed.ok ? parsed.query.aggregate?.metrics.map((metric) => metric.alias) ?? [] : [];
  const ready = aliases.includes(draft.metric) && Number.isFinite(threshold.trim() ? +threshold : NaN);
  const requiresCompare = draft.operator.startsWith('delta_pct_') && (!parsed.ok || !parsed.query.aggregate?.compare);
  const change = (patch: Partial<ITelemetryAlertDefinition>): void => {
    setDraft((old) => ({ ...old, ...patch }));
    setError(null);
    setPreview(null);
  };
  const effective = { ...draft, threshold: Number(threshold) };
  const submitEnabled = ready && !requiresCompare;
  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await new TelemetryClient(endpoint).saveAlert(effective, rule?.id);
      onSaved();
    } catch (reason) {
      setError(Errors.toError(reason).message);
      setBusy(false);
    }
  };

  return (
    <section className="tel-block"
             data-test-id="telemetry-alert-form"
             aria-busy={busy}>
      <Link className="wb-back"
            href={telemetryHref(location, 'alerts')}>All alert rules</Link>
      <form className="tel-card"
            onSubmit={(event) => {
              event.preventDefault();
              if (submitEnabled && !busy) void save();
            }}>
        <h2 className="tel-card__title">{rule ? 'Edit alert' : 'New alert'}</h2>
        <fieldset className="tel-workspace__form"
                  disabled={busy}
                  data-frozen={busy || undefined}>
          <AlertQueryFields draft={draft}
                            aliases={aliases}
                            parsed={parsed}
                            requiresCompare={requiresCompare}
                            onChange={change} />
          <AlertThresholdFields draft={draft}
                                aliases={aliases}
                                threshold={threshold}
                                onChange={change}
                                onThreshold={(value) => {
                                  setThreshold(value); setPreview(null);
                                }} />
          <AlertTargetFields draft={draft}
                             onChange={change} />
          {error ? <p className="tel-error"
                      role="alert">{error}</p> : null}
          {preview ? <AlertPreview endpoint={endpoint}
                                   draft={effective}
                                   query={preview} /> : null}
          <div className="wb-form-footer">
            <PreviewAlertButton rule={effective}
                                disabled={!submitEnabled}
                                onPreview={setPreview}
                                onError={setError} />
            <button type="submit"
                    className="tel-btn tel-btn--active wb-form-footer__primary"
                    disabled={!submitEnabled}
                    data-test-id="telemetry-alert-save">{busy ? 'Saving…' : 'Save alert'}</button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
