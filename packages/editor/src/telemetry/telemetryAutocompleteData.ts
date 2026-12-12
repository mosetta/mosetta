import type { IProjectTelemetryCatalog, ITelemetryEventSchema, ITelemetryFieldSchema } from '@mosetta/telemetry/schema';

export interface ISystemFieldSpec {
  readonly key: string;
  readonly suffix: string;
  readonly hint: string;
  readonly values?: readonly string[];
}

export interface ISystemGroupFieldSpec {
  readonly key: string;
  readonly hint: string;
}

export interface IPipeTemplateSpec {
  readonly label: string;
  readonly expression: string;
  readonly hint: string;
}

export interface IOrderedCatalogEvent {
  readonly event: ITelemetryEventSchema;
  readonly sourceLabel: string;
}

export interface IDeclaredFieldInfo {
  field: ITelemetryFieldSchema;
  readonly eventNames: string[];
}

export const SYSTEM_FIELDS: readonly ISystemFieldSpec[] = [
  { key: 'last', suffix: '=', hint: 'time range: 15m | 1h | 24h | 7d | 14d | 30d | 90d | 180d', values: ['15m', '30m', '1h', '6h', '24h', '7d', '14d', '30d', '90d', '180d', 'all'] },
  { key: 'ts', suffix: '>=', hint: 'timestamp: -1h, -24h, or ISO date (2026-11-28)' },
  { key: 'event', suffix: '=', hint: 'event name' },
  { key: 'level', suffix: '=', hint: 'enum: info | warn | error', values: ['info', 'warn', 'error'] },
  { key: 'stage', suffix: '=', hint: 'enum: edge | gate | route | ssr | action | client', values: ['edge', 'gate', 'route', 'ssr', 'action', 'client'] },
  { key: 'kind', suffix: '=', hint: 'enum: event | metric | error', values: ['event', 'metric', 'error'] },
  { key: 'route', suffix: '=', hint: 'page route pattern (e.g. /product/*)' },
  { key: 'tile', suffix: '=', hint: 'tile name' },
  { key: 'tileBrand', suffix: '=', hint: 'tile palette package' },
  { key: 'tileVersion', suffix: '=', hint: 'tile palette version' },
  { key: 'pageId', suffix: '=', hint: 'page blueprint id' },
  { key: 'nodeId', suffix: '=', hint: 'canvas node id' },
  { key: 'errorFingerprint', suffix: '=', hint: 'grouped error fingerprint' },
  { key: 'duration', suffix: '>', hint: 'number (ms)' },
  { key: 'status', suffix: '=', hint: 'HTTP status code' },
  { key: 'trace', suffix: '=', hint: 'trace id' },
  { key: 'visitor', suffix: '=', hint: 'daily visitor hash' },
];

export const SYSTEM_GROUP_FIELDS: readonly ISystemGroupFieldSpec[] = [
  { key: 'route', hint: 'page route' },
  { key: 'event', hint: 'event name' },
  { key: 'tile', hint: 'tile name' },
  { key: 'tileBrand', hint: 'tile palette package' },
  { key: 'tileVersion', hint: 'tile palette version' },
  { key: 'errorFingerprint', hint: 'grouped error fingerprint' },
  { key: 'stage', hint: 'pipeline stage' },
  { key: 'level', hint: 'log level' },
  { key: 'status', hint: 'HTTP status' },
  { key: 'time(1m)', hint: '1-minute buckets' },
  { key: 'time(5m)', hint: '5-minute buckets' },
  { key: 'time(1h)', hint: '1-hour buckets' },
];

export const DEFAULT_PIPE_TEMPLATES: readonly IPipeTemplateSpec[] = [
  { label: 'count by route', expression: 'count by route', hint: 'count events per route' },
  { label: 'count by event', expression: 'count by event', hint: 'count by event name' },
  { label: 'count by time(5m)', expression: 'count by time(5m)', hint: 'time series (5m buckets)' },
  { label: 'p95(duration) by route', expression: 'p95(duration) by route', hint: '95th percentile latency' },
  { label: 'avg(duration) by tile', expression: 'avg(duration) by tile', hint: 'average latency per tile' },
  { label: 'uniq(visitor) by route', expression: 'uniq(visitor) by route', hint: 'unique daily visitors' },
  { label: 'error_rate by route', expression: 'error_rate by route', hint: 'error events as a percentage of all events' },
  { label: 'p99(duration) by route', expression: 'p99(duration) by route', hint: '99th percentile latency' },
  { label: 'count_if(status>=500) by route', expression: 'count_if(status>=500) by route', hint: 'count failed HTTP requests' },
  { label: 'compare prev', expression: 'compare prev', hint: 'compare with the preceding period' },
  { label: 'funnel', expression: 'funnel (event="request.end") -> (event="checkout.completed")', hint: 'conversion across an ordered sequence of events' },
];

export const RELATIVE_TIME_VALUES: readonly string[] = ['-30m', '-1h', '-6h', '-24h', '-7d', '-30d'];

/** Pure catalog indexing and hint formatting helpers used by `QueryAutocompleteEngine`. */
export class TelemetryCatalogIndex {
  static extractSelectedEventName(filterPart: string): string | null {
    const match = /(?:^|\s)(?:event|name)\s*=\s*([a-zA-Z0-9._:-]+)(?:\s|$)/.exec(filterPart);
    return match ? match[1] : null;
  }

  static describeField(field: ITelemetryFieldSchema): string {
    if (field.type === 'enum' && field.values?.length) {
      const preview = field.values.slice(0, 4).join(' | ');
      return `enum: ${preview}${field.values.length > 4 ? ' …' : ''}`;
    }
    if (field.type === 'number' && field.unit) return `number (${field.unit})`;
    return field.description ? `${field.type} — ${field.description}` : field.type;
  }

  static formatEventHint(event: ITelemetryEventSchema, sourceLabel: string): string {
    if (event.description) return `[${sourceLabel}] ${event.description}`;
    return `[${sourceLabel}]${event.stage ? ` stage: ${event.stage}` : ''}`;
  }

  static orderedEvents(catalog: IProjectTelemetryCatalog | null): IOrderedCatalogEvent[] {
    if (!catalog) return [];
    const paletteItems: IOrderedCatalogEvent[] = [];
    const hostItems: IOrderedCatalogEvent[] = [];
    const seen = new Set<string>();

    for (const group of catalog.groups) {
      const sourceLabel = group.source === 'host'
        ? 'host'
        : group.tileName
          ? `${group.brand}/${group.tileName}`
          : group.brand;
      const target = group.source === 'host' ? hostItems : paletteItems;
      for (const event of group.events) {
        if (seen.has(event.name)) continue;
        seen.add(event.name);
        target.push({ event, sourceLabel });
      }
    }

    for (const event of catalog.events) {
      if (seen.has(event.name)) continue;
      seen.add(event.name);
      hostItems.push({ event, sourceLabel: 'host' });
    }

    return [...paletteItems, ...hostItems];
  }

  static collectDeclaredFields(
    catalog: IProjectTelemetryCatalog | null,
    selectedEvent: string | null,
  ): Map<string, IDeclaredFieldInfo> {
    const map = new Map<string, IDeclaredFieldInfo>();
    if (!catalog) return map;
    const scoped = selectedEvent ? catalog.events.filter((ev) => ev.name === selectedEvent) : catalog.events;
    const list = scoped.length > 0 ? scoped : catalog.events;
    for (const ev of list) {
      for (const entry of Object.entries(ev.fields)) {
        TelemetryCatalogIndex.mergeDeclaredField(map, ev.name, entry);
      }
    }
    return map;
  }

  private static mergeDeclaredField(
    map: Map<string, IDeclaredFieldInfo>,
    eventName: string,
    entry: readonly [string, ITelemetryFieldSchema],
  ): void {
    const [key, field] = entry;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { field, eventNames: [eventName] });
      return;
    }
    if (!existing.eventNames.includes(eventName)) existing.eventNames.push(eventName);
    if (existing.field.type === 'enum' && field.type === 'enum' && field.values) {
      const merged = [...new Set([...(existing.field.values ?? []), ...field.values])];
      existing.field = { ...existing.field, values: merged };
    }
  }
}
