/**
 * @ui-surface workbench.telemetry-kpis — Telemetry KPI summary cards
 * @ui-case workbench.telemetry-kpis.summary-and-error-state — Telemetry KPI cards display traces, visitors, events, and highlighted error count, and show fetch errors
 */
import { Errors } from '@mosetta/core';
import { defineComponentSide, useIsPreviewMode, useSettings } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { useEffect, useState, type ReactElement } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { PREVIEW_TELEMETRY_KPIS } from '../../src/telemetry/telemetryPreviewData';
import {
  telemetryStateStore,
  type TTelemetryWindow,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryKpisSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
}

const EMPTY_KPI = { rootTraces: 0, rootVisitors: 0, totalEvents: 0, totalErrors: 0 };

function TelemetryKpis(): ReactElement | null {
  const preview = useIsPreviewMode();
  const settings = useSettings<ITelemetryKpisSettings>();
  const endpoint = useHostCapability('telemetry');
  const { q, rev } = useTelemetryQueryState({ query: settings.query, window: settings.window });
  const [counts, setCounts] = useState(() => (preview ? { ...PREVIEW_TELEMETRY_KPIS } : EMPTY_KPI));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (preview || !endpoint) return undefined;
    const ctrl = new AbortController();
    const done = telemetryStateStore.beginFetch();
    const client = new TelemetryClient(endpoint);

    setError(null);
    client.fetchPipeline({ query: q, signal: ctrl.signal })
      .then((data) => {
        setCounts({
          rootTraces: data.rootTraces,
          rootVisitors: data.rootVisitors,
          totalEvents: data.totalEvents,
          totalErrors: data.totalErrors,
        });
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(Errors.toError(err).message || 'Failed to load KPIs');
      })
      .finally(() => {
        done();
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [preview, endpoint, q, rev]);

  if (!preview && !endpoint) return null;

  const displayed = preview ? PREVIEW_TELEMETRY_KPIS : counts;

  return (
    <div className="tel-block"
         data-test-id="telemetry-kpis">
      {error ? <div className="tel-error">{error}</div> : null}
      <div className="tel-kpis">
        <div className="tel-kpi">
          <div className="tel-kpi__label">Traces</div>
          <div className="tel-kpi__value">{displayed.rootTraces}</div>
        </div>
        <div className="tel-kpi">
          <div className="tel-kpi__label">Visitors</div>
          <div className="tel-kpi__value">{displayed.rootVisitors}</div>
        </div>
        <div className="tel-kpi">
          <div className="tel-kpi__label">Events</div>
          <div className="tel-kpi__value">{displayed.totalEvents}</div>
        </div>
        <div className="tel-kpi">
          <div className="tel-kpi__label">Errors</div>
          <div className={`tel-kpi__value${displayed.totalErrors > 0 ? ' tel-kpi__value--error' : ''}`}>
            {displayed.totalErrors}
          </div>
        </div>
      </div>
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryKpisSettings>({
  Component: TelemetryKpis,
  defaultSettings() {
    return { query: '' };
  },
}));
