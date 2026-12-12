/**
 * @ui-surface workbench.telemetry-pipeline — Telemetry ingestion pipeline status view
 * @ui-case workbench.telemetry-pipeline.stages-and-drilldown — Pipeline view renders empty state, displays stage nodes when traces exist, navigates to filtered events on node click, and surfaces errors
 */
import { Errors } from '@mosetta/core';
import { defineComponentSide, useDiOptional, useIsPreviewMode, useRoute, useSettings } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { IPipelineResult } from '@mosetta/telemetry';
import { TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { PREVIEW_TELEMETRY_PIPELINE } from '../../src/telemetry/telemetryPreviewData';
import {
  TelemetryStateStore,
  telemetryStateStore,
  type TTelemetryWindow,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import { PipelineGraphLayout } from './pipelineLayout';
import { PipelineStagesSvg } from './pipelineStages';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryPipelineSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
  readonly title?: string;
}

const EMPTY_PIPELINE: IPipelineResult = {
  rootTraces: 0,
  rootVisitors: 0,
  totalEvents: 0,
  totalErrors: 0,
  routes: [],
  nodes: [],
  edges: [],
};

export function TelemetryPipeline(): ReactElement | null {
  const preview = useIsPreviewMode();
  const settings = useSettings<ITelemetryPipelineSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q, rev } = useTelemetryQueryState({ query: settings.query, window: settings.window });

  const [pipeline, setPipeline] = useState<IPipelineResult>(() => (preview ? PREVIEW_TELEMETRY_PIPELINE : EMPTY_PIPELINE));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (preview || !endpoint) return undefined;
    const ctrl = new AbortController();
    const done = telemetryStateStore.beginFetch();
    const client = new TelemetryClient(endpoint);

    setLoading(true);
    setError(null);
    client.fetchPipeline({ query: q, signal: ctrl.signal })
      .then((data) => {
        setPipeline(data);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(Errors.toError(err).message || 'Failed to load pipeline');
      })
      .finally(() => {
        done();
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [preview, endpoint, q, rev]);

  const effectivePipeline = preview ? PREVIEW_TELEMETRY_PIPELINE : pipeline;
  const layout = useMemo(() => PipelineGraphLayout.compute(effectivePipeline), [effectivePipeline]);

  if (!preview && !endpoint) return null;

  const openEventsForNode = (eventName: string): void => {
    if (preview) return;
    const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry');
    const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
    const nextQ = TelemetryTimeRangeParser.appendQueryFilter(q, 'event', eventName);
    const href = TelemetryStateStore.buildPageHref({ base, section: 'events', q: nextQ, scopeId });
    TelemetryStateStore.navigate({ href, router });
  };

  return (
    <div className="tel-block"
         data-test-id="telemetry-pipeline">
      {error ? <div className="tel-error">{error}</div> : null}
      <div className="tel-card">
        {settings.title ? (
          <div className="tel-card__head">
            <h2 className="tel-card__title">{settings.title}</h2>
            <span className="tel-card__meta">{!preview && loading ? '' : `${effectivePipeline.rootTraces} traces`}</span>
          </div>
        ) : null}
        {effectivePipeline.nodes.length === 0 ? (
          loading ? (
            <WorkbenchSkeleton variant="telemetry"
                               label="Loading pipeline"
                               rows={3} />
          ) : (
            <div className="tel-empty">
              No traced events yet for the current query. Visit a page of your site to populate the route pipeline.
            </div>
          )
        ) : (
          <PipelineStagesSvg layout={layout}
                             onSelectNode={openEventsForNode} />
        )}
      </div>
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryPipelineSettings>({
  Component: TelemetryPipeline,
  defaultSettings() {
    return { query: '' };
  },
}));
