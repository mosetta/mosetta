import type {
  IAggregateResult,
  IPipelineResult,
  ITelemetryEvent,
  ITelemetryQueryResult,
} from '@mosetta/telemetry';
import type { IProjectTelemetryCatalog, ITelemetryEventSchema } from '@mosetta/telemetry/schema';

const PREVIEW_PALETTE_EVENTS: readonly ITelemetryEventSchema[] = [
  {
    name: 'checkout.started',
    stage: 'client',
    kind: 'event',
    description: 'Visitor entered the checkout flow.',
    fields: {
      currency: { type: 'enum', values: ['USD', 'EUR', 'GBP'] },
      amount: { type: 'number', unit: 'cents' },
    },
  },
  {
    name: 'cart.updated',
    stage: 'client',
    kind: 'event',
    description: 'Cart quantity or items changed.',
    fields: {
      items: { type: 'number', unit: 'count' },
    },
  },
];

const PREVIEW_HOST_EVENTS: readonly ITelemetryEventSchema[] = [
  {
    name: 'request.end',
    stage: 'edge',
    kind: 'event',
    description: 'Edge finished serving an incoming page or API request.',
    fields: {
      duration: { type: 'number', unit: 'ms' },
      status: { type: 'enum', values: ['200', '304', '404', '500'] },
    },
  },
  {
    name: 'ssr.render',
    stage: 'ssr',
    kind: 'event',
    description: 'Server-side render completed for a route.',
    fields: {
      duration: { type: 'number', unit: 'ms' },
    },
  },
];

export const PREVIEW_TELEMETRY_CATALOG: IProjectTelemetryCatalog = {
  projectId: 'preview-project',
  schemaHash: 'p4c8e',
  events: [...PREVIEW_PALETTE_EVENTS, ...PREVIEW_HOST_EVENTS],
  groups: [
    {
      source: 'palette',
      brand: '@mosetta/shop',
      tileName: 'checkout',
      version: '1.4.0',
      events: PREVIEW_PALETTE_EVENTS,
    },
    {
      source: 'host',
      brand: 'mosetta-host',
      events: PREVIEW_HOST_EVENTS,
    },
  ],
};

const PREVIEW_EVENT_BASE: Omit<
  ITelemetryEvent,
  'ts' | 'traceId' | 'kind' | 'level' | 'name' | 'stage' | 'route' | 'path' | 'tileName' | 'tileSide' | 'statusCode' | 'durationMs' | 'message' | 'attrs'
> = {
  projectId: 'preview-project',
  visitorHash: 'v-9a1f2b',
  host: 'preview.mosetta.dev',
  pageId: 'home',
  tileBrand: '@mosetta/shop',
  tileVersion: '1.4.0',
  nodeId: 'n-preview-1',
  errorFingerprint: '',
};

const PREVIEW_EVENT_ROWS: readonly ITelemetryEvent[] = [
  {
    ...PREVIEW_EVENT_BASE,
    ts: '2026-12-09T12:45:12.140Z',
    traceId: 'tr-8f3a1c0294be1',
    kind: 'event',
    level: 'info',
    name: 'request.end',
    stage: 'edge',
    route: '/',
    path: '/',
    tileName: 'hero',
    tileSide: 'component',
    statusCode: 200,
    durationMs: 28,
    message: 'Served home page',
    attrs: { region: 'fra' },
  },
  {
    ...PREVIEW_EVENT_BASE,
    ts: '2026-12-09T12:44:58.410Z',
    traceId: 'tr-8f3a1c0294be1',
    kind: 'event',
    level: 'info',
    name: 'ssr.render',
    stage: 'ssr',
    route: '/pricing',
    path: '/pricing',
    tileName: 'pricingCard',
    tileSide: 'ssr',
    statusCode: 200,
    durationMs: 19,
    message: 'Rendered pricing tiers',
    attrs: { tierCount: 3 },
  },
  {
    ...PREVIEW_EVENT_BASE,
    ts: '2026-12-09T12:44:21.005Z',
    traceId: 'tr-7c19e4b102aa8',
    kind: 'event',
    level: 'info',
    name: 'checkout.started',
    stage: 'client',
    route: '/checkout',
    path: '/checkout',
    tileName: 'checkout',
    tileSide: 'component',
    statusCode: 0,
    durationMs: 0,
    message: 'Opened checkout drawer',
    attrs: { currency: 'USD', amount: 4900 },
  },
  {
    ...PREVIEW_EVENT_BASE,
    ts: '2026-12-09T12:43:49.892Z',
    traceId: 'tr-5a02d911ef840',
    kind: 'error',
    level: 'error',
    name: 'action.error',
    stage: 'action',
    route: '/checkout',
    path: '/checkout',
    tileName: 'orderForm',
    tileSide: 'server',
    statusCode: 502,
    durationMs: 142,
    message: 'Upstream payment gateway timeout',
    attrs: { retryable: true },
  },
];

export const PREVIEW_TELEMETRY_EVENTS: ITelemetryQueryResult = {
  events: PREVIEW_EVENT_ROWS,
  total: 128,
  hasMore: true,
};

export const PREVIEW_TELEMETRY_PIPELINE: IPipelineResult = {
  rootTraces: 412,
  rootVisitors: 186,
  totalEvents: 1648,
  totalErrors: 7,
  routes: ['/', '/pricing', '/docs'],
  nodes: [
    {
      name: 'request.start',
      stage: 'edge',
      traces: 412,
      visitors: 186,
      events: 412,
      errors: 0,
      p50Ms: 2,
      p95Ms: 6,
      shareOfRoot: 100,
    },
    {
      name: 'route.match',
      stage: 'route',
      traces: 408,
      visitors: 185,
      events: 408,
      errors: 0,
      p50Ms: 3,
      p95Ms: 8,
      shareOfRoot: 99,
    },
    {
      name: 'ssr.render',
      stage: 'ssr',
      traces: 396,
      visitors: 180,
      events: 396,
      errors: 5,
      p50Ms: 18,
      p95Ms: 42,
      shareOfRoot: 96,
    },
    {
      name: 'request.end',
      stage: 'edge',
      traces: 412,
      visitors: 186,
      events: 412,
      errors: 2,
      p50Ms: 26,
      p95Ms: 54,
      shareOfRoot: 100,
    },
    {
      name: 'checkout.started',
      stage: 'client',
      traces: 94,
      visitors: 72,
      events: 94,
      errors: 0,
      p50Ms: 0,
      p95Ms: 0,
      shareOfRoot: 23,
    },
  ],
  edges: [
    { from: 'request.start', to: 'route.match', traces: 408, errors: 0 },
    { from: 'route.match', to: 'ssr.render', traces: 396, errors: 5 },
    { from: 'ssr.render', to: 'request.end', traces: 396, errors: 2 },
    { from: 'request.end', to: 'checkout.started', traces: 94, errors: 0 },
  ],
};

export const PREVIEW_TELEMETRY_KPIS = {
  rootTraces: PREVIEW_TELEMETRY_PIPELINE.rootTraces,
  rootVisitors: PREVIEW_TELEMETRY_PIPELINE.rootVisitors,
  totalEvents: PREVIEW_TELEMETRY_PIPELINE.totalEvents,
  totalErrors: PREVIEW_TELEMETRY_PIPELINE.totalErrors,
} as const;

export const PREVIEW_TELEMETRY_METRICS: IAggregateResult = {
  kind: 'table',
  query: 'event=request.end | count, p95(duration) by route',
  totalEvents: 412,
  columns: [
    { key: 'route', label: 'route', role: 'group' },
    { key: 'count', label: 'count', role: 'metric', unit: 'count' },
    { key: 'p95_duration', label: 'p95(duration)', role: 'metric', unit: 'ms' },
  ],
  rows: [
    { route: '/', count: 214, p95_duration: 32 },
    { route: '/pricing', count: 118, p95_duration: 44 },
    { route: '/docs', count: 80, p95_duration: 27 },
  ],
};
