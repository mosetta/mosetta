import { Errors } from '@mosetta/core';
import { Link } from '@mosetta/react';
import type { ITelemetryDashboardDefinition, ITelemetryDashboardWidget } from '@mosetta/telemetry/management';
import { QUERY_MAX_BATCH_SIZE, QUERY_MAX_LENGTH, TelemetryQueryParser } from '@mosetta/telemetry/query';
import { Composer, ConfirmDialog, Select } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import '@mosetta/ui/dialog.css';
import '@mosetta/ui/select.css';
import { useState, type ReactElement } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { newTelemetryWidget, telemetryDashboardSlug } from './telemetryDashboardPresets';
import { telemetryHref, VIZ_OPTIONS, type ITelemetryLocation } from './telemetryWorkspaceModel';

const EMPTY_DASHBOARD: ITelemetryDashboardDefinition = { slug: '', title: '', description: '', widgets: [] };

function WidgetEditor({ widget, canMoveUp, canMoveDown, onChange, onMove, onRemove }: {
  readonly widget: ITelemetryDashboardWidget;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onChange: (patch: Partial<ITelemetryDashboardWidget>) => void;
  readonly onMove: (shift: -1 | 1) => void;
  readonly onRemove: () => void;
}): ReactElement {
  const parsed = TelemetryQueryParser.parse(widget.query);
  return (
    <li className="wb-card"
        data-test-id="telemetry-dashboard-widget-form"
        data-widget={widget.id}>
      <div className="tel-workspace__fields">
        <label>Widget title
          <input required
                 maxLength={120}
                 className="tel-bar__input"
                 value={widget.title}
                 onChange={(event) => onChange({ title: event.target.value })} />
        </label>
        <label>Visualization
          <Select value={widget.viz}
                  options={VIZ_OPTIONS}
                  ariaLabel="Widget visualization"
                  onChange={(next) => {
                    const chosen = VIZ_OPTIONS.find(({ value }) => value === next);
                    if (chosen) onChange({ viz: chosen.value });
                  }} />
        </label>
        <label>Width
          <Select value={String(widget.span ?? 1)}
                  ariaLabel="Widget width"
                  options={[{ value: '1', label: 'One column' }, { value: '2', label: 'Two columns' }]}
                  onChange={(next) => onChange({ span: next === '2' ? 2 : 1 })} />
        </label>
      </div>
      <label>MQL query
        <input required
               className="tel-bar__input"
               maxLength={QUERY_MAX_LENGTH}
               value={widget.query}
               data-test-id="telemetry-dashboard-widget-query"
               onChange={(event) => onChange({ query: event.target.value })} />
      </label>
      {!parsed.ok ? <p className="tel-bar__error">{parsed.error}</p> : null}
      <div className="tel-workspace__toolbar">
        <button type="button"
                className="tel-btn"
                disabled={!canMoveUp}
                onClick={() => onMove(-1)}>Move up</button>
        <button type="button"
                className="tel-btn"
                disabled={!canMoveDown}
                onClick={() => onMove(1)}>Move down</button>
        <button type="button"
                className="tel-btn wb-button--danger-muted"
                onClick={onRemove}>Remove widget</button>
      </div>
    </li>
  );
}

function DashboardNameFields({ values, busy, onChange }: {
  readonly values: ITelemetryDashboardDefinition;
  readonly busy: boolean;
  readonly onChange: (patch: Partial<ITelemetryDashboardDefinition>) => void;
}): ReactElement {
  const [autoSlug, setAutoSlug] = useState(!values.slug);
  return (
    <>
      <div className="tel-workspace__fields">
        <label>Title
          <input required
                 maxLength={120}
                 className="tel-bar__input"
                 value={values.title}
                 data-test-id="telemetry-dashboard-title"
                 onChange={(event) => {
                   const title = event.target.value;
                   onChange(autoSlug ? { title, slug: telemetryDashboardSlug(title) } : { title });
                 }} />
        </label>
        <label>Slug
          <input required
                 maxLength={80}
                 pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
                 className="tel-bar__input"
                 value={values.slug}
                 onChange={(event) => {
                   setAutoSlug(false);
                   onChange({ slug: event.target.value });
                 }} />
        </label>
      </div>
      <div>
        <p className="wb-section__title">Description</p>
        <Composer value={values.description}
                  disabled={busy}
                  maxLength={500}
                  placeholder="What does this dashboard track?"
                  onChange={(description) => onChange({ description })} />
      </div>
    </>
  );
}

function DashboardWidgetsForm({ widgets, onChange }: {
  readonly widgets: readonly ITelemetryDashboardWidget[];
  readonly onChange: (widgets: readonly ITelemetryDashboardWidget[]) => void;
}): ReactElement {
  const reorder = (index: number, shift: -1 | 1): void => {
    const ordered = [...widgets];
    const other = index + shift;
    if (other < 0 || other >= ordered.length) return;
    [ordered[index], ordered[other]] = [ordered[other], ordered[index]];
    onChange(ordered);
  };
  return (
    <>
      <h3 className="wb-section__title">Widgets</h3>
      <ol className="tel-workspace__widget-forms">
        {widgets.map((widget, index) => (
          <WidgetEditor key={widget.id}
                        widget={widget}
                        canMoveUp={index > 0}
                        canMoveDown={index + 1 < widgets.length}
                        onChange={(patch) => onChange(widgets.map((item) => item.id === widget.id ? { ...item, ...patch } : item))}
                        onMove={(shift) => reorder(index, shift)}
                        onRemove={() => onChange(widgets.filter((item) => item.id !== widget.id))} />
        ))}
      </ol>
      <button type="button"
              className="tel-btn tel-workspace__add-widget"
              disabled={widgets.length >= QUERY_MAX_BATCH_SIZE}
              data-test-id="telemetry-dashboard-add-widget"
              onClick={() => onChange([...widgets, newTelemetryWidget()])}>Add widget</button>
    </>
  );
}

export function DashboardForm({ endpoint, location, draft, id, updatedAtMs, goTo }: {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly draft?: ITelemetryDashboardDefinition;
  readonly id?: string;
  readonly updatedAtMs?: number;
  readonly goTo: (href: string) => void;
}): ReactElement {
  const [values, setValues] = useState(draft ?? EMPTY_DASHBOARD);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dashboardList = telemetryHref(location, 'dashboards');
  const valid = values.widgets.every(({ query }) => query.trim() && TelemetryQueryParser.parse(query).ok);
  const change = (patch: Partial<ITelemetryDashboardDefinition>): void => {
    setValues((current) => ({ ...current, ...patch }));
    setError(null);
  };
  const commit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const updated = await new TelemetryClient(endpoint).saveDashboard(values, id, updatedAtMs);
      goTo(telemetryHref(location, 'dashboards', { dashboard: updated.id }));
    } catch (reason) {
      setError(Errors.toError(reason).message);
      setBusy(false);
    }
  };
  const remove = async (): Promise<void> => {
    if (!id) return;
    setBusy(true);
    setError(null);
    try {
      await new TelemetryClient(endpoint).deleteDashboard(id);
      goTo(dashboardList);
    } catch (reason) {
      setError(Errors.toError(reason).message);
      setBusy(false);
    }
  };

  return (
    <section className="tel-block"
             data-test-id="telemetry-dashboard-form"
             aria-busy={busy}>
      <Link className="wb-back"
            href={dashboardList}>All dashboards</Link>
      <form className="tel-card"
            onSubmit={(event) => {
              event.preventDefault(); if (!busy && valid) void commit();
            }}>
        <h2 className="tel-card__title">{id ? 'Edit dashboard' : 'New dashboard'}</h2>
        <fieldset className="tel-workspace__form"
                  disabled={busy}
                  data-frozen={busy || undefined}>
          <DashboardNameFields values={values}
                               busy={busy}
                               onChange={change} />
          <DashboardWidgetsForm widgets={values.widgets}
                                onChange={(widgets) => change({ widgets })} />
          {error && !removing ? <p className="tel-error"
                                   role="alert">{error}</p> : null}
          <div className="wb-form-footer">
            {id ? <button type="button"
                          className="tel-btn wb-button--danger-muted"
                          onClick={() => setRemoving(true)}>Delete dashboard</button> : null}
            <button type="submit"
                    className="tel-btn tel-btn--active wb-form-footer__primary"
                    disabled={!valid}
                    data-test-id="telemetry-dashboard-save">{busy ? 'Saving…' : 'Save dashboard'}</button>
          </div>
        </fieldset>
      </form>
      <ConfirmDialog open={removing}
                     title="Delete dashboard"
                     description={values.title}
                     confirmLabel="Delete dashboard"
                     testId="telemetry-dashboard-delete"
                     busy={busy}
                     error={error}
                     onCancel={() => {
                       setRemoving(false); setError(null);
                     }}
                     onConfirm={() => void remove()} />
    </section>
  );
}
