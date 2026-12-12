import { Errors } from '@mosetta/core';
import { telemetryAlertMatches, telemetryAlertQuery, type ITelemetryAlertDefinition } from '@mosetta/telemetry/management';
import type { ITelemetryMqlBatchItem } from '@mosetta/telemetry/query';
import type { ReactElement } from 'react';
import { DatasetWarnings } from './datasetView';
import { datasetRows, printableCell, telemetryWindowBounds, windowOf } from './telemetryWorkspaceModel';
import { useMqlBatch } from './useMqlBatch';

export function AlertPreview({ endpoint, draft, query }: {
  readonly endpoint: string;
  readonly draft: ITelemetryAlertDefinition;
  readonly query: ITelemetryMqlBatchItem;
}): ReactElement {
  const result = useMqlBatch(endpoint, [query]);
  const dataset = result.results[0]?.dataset;
  const error = result.error ?? result.results[0]?.error?.message;
  const rows = dataset ? datasetRows(dataset) : [];
  const matches = rows.filter((row) => {
    const value = row[draft.metric];
    const deltaPct = (row.deltaPct as Readonly<Record<string, number | null>> | undefined)?.[draft.metric];
    return telemetryAlertMatches(draft, typeof value === 'number' ? value : null, deltaPct ?? null);
  });
  const first = rows[0]?.[draft.metric];
  return (
    <div className="tel-card"
         data-test-id="telemetry-alert-preview-result"
         aria-live="polite">
      {dataset ? <DatasetWarnings dataset={dataset} /> : null}
      {result.loading ? 'Checking the current data…' : null}
      {error ? <p className="tel-error"
                  role="alert">{error}</p> : null}
      {dataset ? (
        <p>{matches.length ? `Would trigger on ${matches.length}\u00A0${matches.length === 1 ? 'result' : 'results'}` : 'Would not trigger'}
          {first === undefined ? '' : `\u00A0· current value ${printableCell(first)}`}</p>
      ) : null}
    </div>
  );
}

export function PreviewAlertButton({ rule, disabled, onPreview, onError }: {
  readonly rule: ITelemetryAlertDefinition;
  readonly disabled: boolean;
  readonly onPreview: (value: ITelemetryMqlBatchItem) => void;
  readonly onError: (message: string | null) => void;
}): ReactElement {
  return (
    <button type="button"
            className="tel-btn"
            disabled={disabled}
            data-test-id="telemetry-alert-preview"
            onClick={() => {
              onError(null);
              try {
                onPreview({ id: 'preview', q: telemetryAlertQuery(rule), ...telemetryWindowBounds(windowOf(rule.window)) });
              } catch (reason) {
                onError(Errors.toError(reason).message);
              }
            }}>Preview rule</button>
  );
}
