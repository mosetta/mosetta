/**
 * @ui-surface workbench.telemetry-events — Telemetry live event stream table
 * @ui-case workbench.telemetry-events.table-and-live-tail — Events view loads rows, expands row details, appends field filter to query, toggles live tail SSE stream, and surfaces errors
 */
import { Errors } from '@mosetta/core';
import { defineComponentSide, useIsPreviewMode, useSettings } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import type { ITelemetryEvent, ITelemetryQueryResult } from '@mosetta/telemetry';
import { TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import { type Dispatch, type SetStateAction, useEffect, useRef, useState, type ReactElement } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { PREVIEW_TELEMETRY_EVENTS } from '../../src/telemetry/telemetryPreviewData';
import {
  telemetryStateStore,
  type TTelemetryWindow,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import { TelemetryEventsTable } from './eventsTable';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryEventsSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
  readonly limit?: number;
  readonly showLiveTail?: boolean;
}

function useLiveTailSubscription(options: {
  readonly live: boolean;
  readonly endpoint: string | null;
  readonly query: string;
  readonly setResult: Dispatch<SetStateAction<ITelemetryQueryResult>>;
}): void {
  const { live, endpoint, query, setResult } = options;
  const eventSourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    if (!live || !endpoint || typeof EventSource === 'undefined') {
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      return undefined;
    }
    const client = new TelemetryClient(endpoint);
    const es = new EventSource(client.tailUrl(query));
    eventSourceRef.current = es;
    es.onmessage = (msg) => {
      try {
        const incoming = JSON.parse(msg.data) as ITelemetryEvent[];
        if (!Array.isArray(incoming) || incoming.length === 0) return;
        setResult((prev) => ({
          events: [...incoming.reverse(), ...prev.events].slice(0, 200),
          total: prev.total + incoming.length,
          hasMore: prev.hasMore,
        }));
      } catch {
        // safe: ignore malformed SSE frame without interrupting live tail stream.
      }
    };
    return () => {
      es.close();
      eventSourceRef.current = null;
    };
  }, [live, endpoint, query, setResult]);
}

function TelemetryEventsBody({ initialLoading, effectiveResult, expandedIndex, onToggleExpand, onAddFilter }: {
  readonly initialLoading: boolean;
  readonly effectiveResult: ITelemetryQueryResult;
  readonly expandedIndex: number | null;
  readonly onToggleExpand: (idx: number | null) => void;
  readonly onAddFilter: (field: string, value: string) => void;
}): ReactElement {
  if (initialLoading) {
    return <WorkbenchSkeleton variant="telemetry"
                              label="Loading events"
                              rows={5} />;
  }
  return (
    <div className="tel-table-wrap">
      <TelemetryEventsTable events={effectiveResult.events}
                            expandedIndex={expandedIndex}
                            onToggleExpand={onToggleExpand}
                            onAddFilter={onAddFilter} />
    </div>
  );
}

function TelemetryEvents(): ReactElement | null {
  const preview = useIsPreviewMode();
  const settings = useSettings<ITelemetryEventsSettings>();
  const endpoint = useHostCapability('telemetry');
  const { q, rev, isFixed } = useTelemetryQueryState({ query: settings.query, window: settings.window });
  const limit = settings.limit && settings.limit > 0 ? Math.min(500, settings.limit) : 150;

  const [result, setResult] = useState<ITelemetryQueryResult>(() => (
    preview ? PREVIEW_TELEMETRY_EVENTS : { events: [], total: 0, hasMore: false }
  ));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);

  useEffect(() => {
    if (preview || !endpoint) return undefined;
    const ctrl = new AbortController();
    const done = telemetryStateStore.beginFetch();
    const client = new TelemetryClient(endpoint);

    setLoading(true);
    setError(null);
    client.fetchEvents({ query: q, limit, signal: ctrl.signal })
      .then((data) => {
        setResult(data);
        setExpandedIndex(null);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(Errors.toError(err).message || 'Failed to load events');
      })
      .finally(() => {
        done();
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [preview, endpoint, q, rev, limit]);

  useLiveTailSubscription({ live: preview ? false : live, endpoint: preview ? null : endpoint, query: q, setResult });

  if (!preview && !endpoint) return null;

  const effectiveResult = preview ? PREVIEW_TELEMETRY_EVENTS : result;
  const initialLoading = !preview && loading && effectiveResult.events.length === 0;
  const addFilter = (field: string, value: string): void => {
    if (preview || isFixed || !value) return;
    telemetryStateStore.writeUrlState({ q: TelemetryTimeRangeParser.appendQueryFilter(q, field, value) });
  };

  return (
    <div className="tel-block"
         data-test-id="telemetry-events">
      {error ? <div className="tel-error">{error}</div> : null}
      <div className="tel-card__head">
        <span className="tel-card__meta">
          {initialLoading ? '' : `Showing ${effectiveResult.events.length} of ${effectiveResult.total} events`}
        </span>
        {settings.showLiveTail !== false ? (
          <button type="button"
                  className={`tel-btn${live ? ' tel-btn--live' : ''}`}
                  data-test-id="telemetry-live-toggle"
                  onClick={() => setLive((prev) => !prev)}>
            {live ? 'Live Tail: ON' : 'Live Tail'}
          </button>
        ) : null}
      </div>
      <TelemetryEventsBody initialLoading={initialLoading}
                           effectiveResult={effectiveResult}
                           expandedIndex={expandedIndex}
                           onToggleExpand={setExpandedIndex}
                           onAddFilter={addFilter} />
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryEventsSettings>({
  Component: TelemetryEvents,
  defaultSettings() {
    return { query: '', limit: 150, showLiveTail: true };
  },
}));
