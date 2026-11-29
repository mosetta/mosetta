import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import type { IPipelineResult } from '@mosetta/telemetry';
import { EditorRequestError } from '../src/errors';
import { QueryAutocompleteEngine, computeTelemetrySuggestions, isMidTokenDraft } from '../src/telemetry/telemetryAutocomplete';
import { TelemetryClient } from '../src/telemetry/telemetryClient';
import { TelemetryFormat } from '../src/telemetry/telemetryFormat';
import { RecentQueriesStore, TELEMETRY_RECENTS_STORAGE_KEY, type IKeyValueStorage } from '../src/telemetry/telemetryRecents';
import { TelemetryStateStore } from '../src/telemetry/telemetryState';
import { TelemetryCatalogHelper } from '../tiles/telemetryCatalog/catalogEventCard';
import { PipelineGraphLayout } from '../tiles/telemetryPipeline/pipelineLayout';
import { resolveQueryBarKeyAction } from '../tiles/telemetryQueryBar/queryBarForm';

function createMemoryStorage(): IKeyValueStorage & { readonly raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value);
    },
    removeItem: (key) => {
      raw.delete(key);
    },
  };
}

const SAMPLE_CATALOG: IProjectTelemetryCatalog = {
  schemaHash: 'abc123',
  events: [
    {
      name: 'checkout.started',
      stage: 'client',
      description: 'Visitor entered checkout',
      fields: {
        currency: { type: 'enum', values: ['USD', 'EUR', 'RUB'] },
        total: { type: 'number', unit: 'USD' },
        coupon: { type: 'boolean' },
      },
    },
    {
      name: 'request.end',
      stage: 'edge',
      fields: {
        duration: { type: 'number', unit: 'ms' },
      },
    },
  ],
  groups: [
    {
      source: 'palette',
      brand: 'shop',
      tileName: 'checkout',
      version: '1.0.0',
      events: [
        {
          name: 'checkout.started',
          stage: 'client',
          description: 'Visitor entered checkout',
          fields: {
            currency: { type: 'enum', values: ['USD', 'EUR', 'RUB'] },
            total: { type: 'number', unit: 'USD' },
            coupon: { type: 'boolean' },
          },
        },
      ],
    },
    {
      source: 'host',
      brand: 'mosetta-host',
      events: [
        {
          name: 'request.end',
          stage: 'edge',
          fields: {
            duration: { type: 'number', unit: 'ms' },
          },
        },
      ],
    },
  ],
};

describe('RecentQueriesStore', () => {
  it('normalizes whitespace, deduplicates on re-record, caps entries, and handles remove/clear', () => {
    const storage = createMemoryStorage();
    const store = new RecentQueriesStore(storage, 5);

    expect(RecentQueriesStore.normalize('  event=a   level=error  ')).toBe('event=a level=error');
    expect(store.load()).toEqual([]);

    store.record('level=error', Date.UTC(2026, 10, 28, 10, 0, 0));
    store.record('event=checkout.started', Date.UTC(2026, 10, 28, 10, 5, 0));
    const deduped = store.record('  level=error  ', Date.UTC(2026, 10, 28, 10, 10, 0));

    expect(deduped).toEqual([
      { query: 'level=error', usedAt: '2026-11-28T10:10:00.000Z' },
      { query: 'event=checkout.started', usedAt: '2026-11-28T10:05:00.000Z' },
    ]);

    expect(store.remove('level=error')).toHaveLength(1);
    expect(store.clear()).toEqual([]);
    expect(storage.raw.has(TELEMETRY_RECENTS_STORAGE_KEY)).toBe(false);

    for (let i = 0; i < 8; i++) {
      store.record(`event=ev.${i}`, Date.UTC(2026, 10, 28, 11, 0, i));
    }
    const capped = store.load();
    expect(capped).toHaveLength(5);
    expect(capped[0].query).toBe('event=ev.7');
  });

  it('recovers cleanly from corrupt JSON or throwing storage backends', () => {
    const storage = createMemoryStorage();
    storage.setItem(TELEMETRY_RECENTS_STORAGE_KEY, '{not-json');
    const store = new RecentQueriesStore(storage);
    expect(store.load()).toEqual([]);

    const broken: IKeyValueStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const brokenStore = new RecentQueriesStore(broken);
    expect(brokenStore.load()).toEqual([]);
    expect(brokenStore.record('level=warn', Date.UTC(2026, 10, 28, 12, 0, 0))).toHaveLength(1);
    expect(brokenStore.clear()).toEqual([]);
  });
});

describe('QueryAutocompleteEngine', () => {
  it('orders connected palette events before host events and suggests declared enum/boolean/pipe completions', () => {
    const engine = new QueryAutocompleteEngine();

    const eventSuggestions = engine.suggest('event=', SAMPLE_CATALOG);
    expect(eventSuggestions.map((s) => s.label)).toEqual(['checkout.started', 'request.end']);
    expect(eventSuggestions[0].hint).toContain('[shop/checkout]');

    const enumSuggestions = engine.suggest('event=checkout.started currency=u', SAMPLE_CATALOG);
    expect(enumSuggestions.map((s) => s.label)).toEqual(['currency=USD']);

    const boolSuggestions = engine.suggest('event=checkout.started coupon=', SAMPLE_CATALOG);
    expect(boolSuggestions.map((s) => s.label)).toEqual(['coupon=true', 'coupon=false']);

    const pipeSuggestions = engine.suggest('event=checkout.started | ', SAMPLE_CATALOG);
    expect(pipeSuggestions.some((s) => s.label === 'p95(total) by route')).toBe(true);
    expect(pipeSuggestions.some((s) => s.label === 'count by currency')).toBe(true);

    const groupBySuggestions = engine.suggest('event=checkout.started | count by cur', SAMPLE_CATALOG);
    expect(groupBySuggestions.map((s) => s.label)).toEqual(['currency']);

    // Deprecated facades match engine output
    expect(computeTelemetrySuggestions('level=e', SAMPLE_CATALOG).map((s) => s.label)).toEqual(['level=error']);
    expect(QueryAutocompleteEngine.isMidToken('event=')).toBe(true);
    expect(QueryAutocompleteEngine.isMidToken('event=foo ')).toBe(false);
    expect(isMidTokenDraft('event=foo | ')).toBe(true);
  });
});

describe('TelemetryFormat, TelemetryClient, and helpers', () => {
  it('formats event timestamps, period labels, metric values, and bucket axis labels', () => {
    const dt = TelemetryFormat.formatEventDateTime('2026-11-28T15:04:05.123Z');
    expect(dt.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(dt.time).toMatch(/^\d{2}:\d{2}:\d{2}\.123$/);

    const fallbackDt = TelemetryFormat.formatEventDateTime('invalid-ts');
    expect(fallbackDt).toEqual({ date: '—', time: 'invalid-ts' });

    expect(TelemetryFormat.formatPeriodLabel({ fromMs: undefined, toMs: undefined, isAll: true })).toBe('All time');
    expect(TelemetryFormat.formatPeriodLabel({ fromMs: undefined, toMs: undefined, isAll: false })).toBe('Custom time');
    expect(TelemetryFormat.shortBucketLabel('2026-11-28T15:04:05.000Z')).toBe('15:04:05.000Z'.slice(0, 15));
    expect(TelemetryFormat.formatMetricValue(42, { key: 'p95', label: 'p95', role: 'metric', unit: 'ms' })).toBe('42ms');
    expect(TelemetryFormat.formatMetricValue(undefined, { key: 'c', label: 'count', role: 'metric' })).toBe('0');
  });

  it('throws typed EditorRequestError with parsed offset on failed telemetry HTTP calls', async () => {
    const mockFetch: typeof fetch = () => Promise.resolve(new Response(
      JSON.stringify({ error: { message: 'Unknown token', offset: 6 } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    ));
    const client = new TelemetryClient('/__mosetta__/telemetry', mockFetch);

    let caught: unknown;
    try {
      await client.fetchEvents({ query: 'bad===query', limit: 25 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EditorRequestError);
    expect(AppError.isAppError(caught, 'EDITOR_REQUEST_ERROR')).toBe(true);
    expect((caught as EditorRequestError).status).toBe(400);
    expect((caught as EditorRequestError).message).toBe('Unknown token (at char 7)');
  });

  it('computes telemetry page hrefs, catalog filters, pipeline DAG layout, and keyboard actions', () => {
    const href = TelemetryStateStore.buildPageHref({
      base: '/workbench',
      section: 'events',
      q: 'level=error',
      scopeId: 'common',
    });
    expect(href).toContain('/workbench/telemetry/events?q=level%3Derror');

    const { paletteGroups, hostGroups } = TelemetryCatalogHelper.partitionGroups(SAMPLE_CATALOG.groups, 'currency');
    expect(paletteGroups).toHaveLength(1);
    expect(hostGroups).toHaveLength(0);
    expect(TelemetryCatalogHelper.chartQueryForEvent(SAMPLE_CATALOG.events[0])).toBe('event=checkout.started | p95(total) by route');

    const pipeline: IPipelineResult = {
      rootTraces: 10,
      rootVisitors: 5,
      totalEvents: 20,
      totalErrors: 1,
      routes: ['/'],
      nodes: [
        { name: 'request.start', stage: 'edge', traces: 10, shareOfRoot: 100, errors: 0, p50Ms: 1, p95Ms: 2 },
        { name: 'ssr.render', stage: 'ssr', traces: 10, shareOfRoot: 100, errors: 1, p50Ms: 20, p95Ms: 45 },
        { name: 'request.end', stage: 'edge', traces: 10, shareOfRoot: 100, errors: 0, p50Ms: 25, p95Ms: 50 },
      ],
      edges: [
        { from: 'request.start', to: 'ssr.render', traces: 10, errors: 1 },
        { from: 'ssr.render', to: 'request.end', traces: 10, errors: 0 },
      ],
    };
    const layout = PipelineGraphLayout.compute(pipeline);
    expect(layout.positioned).toHaveLength(3);
    expect(layout.routedEdges).toHaveLength(2);
    expect(layout.routedEdges[0].hasErrors).toBe(true);

    const nextMove = resolveQueryBarKeyAction({
      key: 'ArrowDown',
      activeIdx: -1,
      suggestions: [{ label: 'event=', insert: 'event=', kind: 'field' }],
      isParsedOk: true,
    });
    expect(nextMove).toEqual({ kind: 'move', nextIdx: 0 });
  });
});
