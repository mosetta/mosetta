import { Errors } from '@mosetta/core';
import { QUERY_MAX_BATCH_SIZE } from '@mosetta/telemetry/query';
import { Modal, Select } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import '@mosetta/ui/select.css';
import { useId, useState, type ReactElement } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { newTelemetryWidget } from './telemetryDashboardPresets';
import { loadDashboards } from './telemetryDashboards';
import type { IExplorerSavedQuery } from './telemetryExplorer';
import { telemetryHref, type ITelemetryLocation } from './telemetryWorkspaceModel';
import { useTelemetryCollection } from './useTelemetryCollection';

export function SaveQueryToDashboard({ endpoint, location, query, goTo, onClose }: {
  readonly endpoint: string;
  readonly location: ITelemetryLocation;
  readonly query: IExplorerSavedQuery;
  readonly goTo: (href: string) => void;
  readonly onClose: () => void;
}): ReactElement {
  const formId = useId();
  const collection = useTelemetryCollection(endpoint, loadDashboards);
  const [id, setId] = useState('new');
  const [title, setTitle] = useState('Query results');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = collection.items.find((item) => item.id === id);
  const submit = async (): Promise<void> => {
    const label = title.trim();
    if (!label || busy) return;
    if (id === 'new') {
      onClose();
      goTo(telemetryHref(location, 'dashboards', { edit: 'new', q: query.q, viz: query.viz, title: label }));
      return;
    }
    if (!selected || selected.widgets.length >= QUERY_MAX_BATCH_SIZE) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await new TelemetryClient(endpoint).saveDashboard({
        ...selected, widgets: [...selected.widgets, newTelemetryWidget(query, label)],
      }, selected.id, selected.updatedAtMs);
      onClose();
      goTo(telemetryHref(location, 'dashboards', { dashboard: updated.id }));
    } catch (reason) {
      setError(Errors.toError(reason).message);
      setBusy(false);
    }
  };

  return (
    <Modal open
           title="Save to dashboard"
           closeDisabled={busy}
           scopeClassName="tel-workspace"
           testId="telemetry-save-dashboard-dialog"
           onClose={onClose}
           footer={(
             <div className="wb-form-footer">
               <button type="button"
                       className="nc-dialog__btn"
                       disabled={busy}
                       onClick={onClose}>Cancel</button>
               <button type="submit"
                       form={formId}
                       className="nc-dialog__btn nc-dialog__btn--primary wb-form-footer__primary"
                       disabled={busy || !title.trim() || Boolean(id !== 'new' && !selected)}
                       data-test-id="telemetry-save-dashboard-confirm">{id === 'new' ? 'Continue' : 'Save widget'}</button>
             </div>
           )}>
      <form id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}>
        <fieldset className="tel-workspace__form"
                  disabled={busy}
                  data-frozen={busy || undefined}>
          <label>Dashboard
            <Select value={id}
                    onChange={setId}
                    ariaLabel="Dashboard to save to"
                    options={[
                      { value: 'new', label: 'New dashboard' },
                      ...collection.items.map((item) => ({ value: item.id, label: item.title, disabled: item.widgets.length >= QUERY_MAX_BATCH_SIZE })),
                    ]} />
          </label>
          <label>Widget title
            <input required
                   className="tel-bar__input"
                   value={title}
                   maxLength={120}
                   onChange={(event) => setTitle(event.target.value)} />
          </label>
        </fieldset>
        {collection.loading ? <p className="tel-card__meta">Loading dashboards…</p> : null}
        {error || collection.error ? <p className="tel-error"
                                        role="alert">{error ?? collection.error}</p> : null}
      </form>
    </Modal>
  );
}
