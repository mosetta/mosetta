import { defineComponentSide, markInternalTile, useSettings } from '@mosetta/react';
import type { IPipelineResult } from '@mosetta/telemetry';
import { useEffect, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import {
  beginTelemetryFetch,
  defaultFromForQuery,
  readTelemetryError,
  TTelemetryWindow,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryKpisSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
}

const EMPTY_KPI = { rootTraces: 0, rootVisitors: 0, totalEvents: 0, totalErrors: 0 };

function TelemetryKpis() {
  const settings = useSettings<ITelemetryKpisSettings>();
  const endpoint = useHostCapability('telemetry');
  const { q, rev } = useTelemetryQueryState({ query: settings.query, window: settings.window });
  const [counts, setCounts] = useState(EMPTY_KPI);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!endpoint) return undefined;
    const ctrl = new AbortController();
    const done = beginTelemetryFetch();
    const params = new URLSearchParams();
    const from = defaultFromForQuery(q);
    if (from) params.set('from', from);
    if (q.trim()) params.set('q', q.trim());

    setError(null);
    fetch(`${endpoint}/pipeline?${params.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(await readTelemetryError(res, 'KPI load failed'));
        const data = await res.json() as IPipelineResult;
        setCounts({
          rootTraces: data.rootTraces,
          rootVisitors: data.rootVisitors,
          totalEvents: data.totalEvents,
          totalErrors: data.totalErrors,
        });
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load KPIs');
      })
      .finally(() => {
        done();
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [endpoint, q, rev]);

  if (!endpoint) return null;

  return (
    <div className="tel-block"
         data-test-id="telemetry-kpis">
      {error ? <div className="tel-error">{error}</div> : null}
      <div className="tel-kpis">
        <div className="tel-kpi">
          <div className="tel-kpi__label">Traces</div>
          <div className="tel-kpi__value">{counts.rootTraces}</div>
        </div>
        <div className="tel-kpi">
          <div className="tel-kpi__label">Visitors</div>
          <div className="tel-kpi__value">{counts.rootVisitors}</div>
        </div>
        <div className="tel-kpi">
          <div className="tel-kpi__label">Events</div>
          <div className="tel-kpi__value">{counts.totalEvents}</div>
        </div>
        <div className="tel-kpi">
          <div className="tel-kpi__label">Errors</div>
          <div className={`tel-kpi__value${counts.totalErrors > 0 ? ' tel-kpi__value--error' : ''}`}>
            {counts.totalErrors}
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
