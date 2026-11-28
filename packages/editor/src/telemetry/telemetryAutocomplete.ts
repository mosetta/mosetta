import type { IProjectTelemetryCatalog, ITelemetryEventSchema, ITelemetryFieldSchema } from '@mosetta/telemetry/schema';

export interface ITelemetrySuggestion {
  readonly label: string;
  readonly insert: string;
  readonly kind: 'event' | 'field' | 'value' | 'pipe';
  readonly hint?: string;
}

const SYSTEM_FIELDS: ReadonlyArray<{ readonly key: string; readonly suffix: string; readonly hint: string; readonly values?: readonly string[] }> = [
  { key: 'event', suffix: '=', hint: 'event name' },
  { key: 'level', suffix: '=', hint: 'enum: info | warn | error', values: ['info', 'warn', 'error'] },
  { key: 'stage', suffix: '=', hint: 'enum: edge | gate | route | ssr | action | client', values: ['edge', 'gate', 'route', 'ssr', 'action', 'client'] },
  { key: 'kind', suffix: '=', hint: 'enum: event | metric | error', values: ['event', 'metric', 'error'] },
  { key: 'route', suffix: '=', hint: 'page route pattern (e.g. /product/*)' },
  { key: 'tile', suffix: '=', hint: 'tile name' },
  { key: 'duration', suffix: '>', hint: 'number (ms)' },
  { key: 'status', suffix: '=', hint: 'HTTP status code' },
  { key: 'trace', suffix: '=', hint: 'trace id' },
  { key: 'visitor', suffix: '=', hint: 'daily visitor hash' },
];

const SYSTEM_GROUP_FIELDS: ReadonlyArray<{ readonly key: string; readonly hint: string }> = [
  { key: 'route', hint: 'page route' },
  { key: 'event', hint: 'event name' },
  { key: 'tile', hint: 'tile name' },
  { key: 'stage', hint: 'pipeline stage' },
  { key: 'level', hint: 'log level' },
  { key: 'status', hint: 'HTTP status' },
  { key: 'time(1m)', hint: '1-minute buckets' },
  { key: 'time(5m)', hint: '5-minute buckets' },
  { key: 'time(1h)', hint: '1-hour buckets' },
];

function extractSelectedEventName(filterPart: string): string | null {
  const m = /(?:^|\s)(?:event|name)=([a-zA-Z0-9._:-]+)(?:\s|$)/.exec(filterPart);
  return m ? m[1] : null;
}

function collectDeclaredFields(
  catalog: IProjectTelemetryCatalog | null,
  selectedEvent: string | null,
): Map<string, { readonly field: ITelemetryFieldSchema; readonly eventNames: string[] }> {
  const map = new Map<string, { field: ITelemetryFieldSchema; eventNames: string[] }>();
  if (!catalog) return map;
  const scopedEvents: readonly ITelemetryEventSchema[] = selectedEvent
    ? catalog.events.filter((ev) => ev.name === selectedEvent)
    : catalog.events;
  const list = scopedEvents.length > 0 ? scopedEvents : catalog.events;
  for (const ev of list) {
    for (const [key, field] of Object.entries(ev.fields)) {
      const existing = map.get(key);
      if (existing) {
        if (!existing.eventNames.includes(ev.name)) existing.eventNames.push(ev.name);
        if (existing.field.type === 'enum' && field.type === 'enum' && field.values) {
          const merged = [...new Set([...(existing.field.values ?? []), ...field.values])];
          existing.field = { ...existing.field, values: merged };
        }
      } else {
        map.set(key, { field, eventNames: [ev.name] });
      }
    }
  }
  return map;
}

function describeField(field: ITelemetryFieldSchema): string {
  if (field.type === 'enum' && field.values?.length) {
    const preview = field.values.slice(0, 4).join(' | ');
    return `enum: ${preview}${field.values.length > 4 ? ' …' : ''}`;
  }
  if (field.type === 'number' && field.unit) return `number (${field.unit})`;
  return field.description ? `${field.type} — ${field.description}` : field.type;
}

/**
 * Compute schema-aware autocomplete suggestions for the last token of a one-line telemetry query.
 * Supports event names (`event=...`), enum values (`currency=...`), declared & system fields,
 * and pipe aggregations (`| p95(price) by currency`).
 */
export function computeTelemetrySuggestions(
  draft: string,
  catalog: IProjectTelemetryCatalog | null,
  maxItems = 10,
): ITelemetrySuggestion[] {
  const pipeIdx = draft.indexOf('|');
  const filterPart = pipeIdx >= 0 ? draft.slice(0, pipeIdx) : draft;
  const selectedEvent = extractSelectedEventName(filterPart);
  const declaredFields = collectDeclaredFields(catalog, selectedEvent);

  if (pipeIdx >= 0) {
    const afterPipe = draft.slice(pipeIdx + 1);
    const trimmedLeft = afterPipe.trimStart();
    const byMatch = /\bby\s+([^\s]*)$/i.exec(afterPipe);
    if (byMatch) {
      const prefix = byMatch[1].toLowerCase();
      const base = draft.slice(0, draft.length - byMatch[1].length);
      const out: ITelemetrySuggestion[] = [];
      for (const [key, info] of declaredFields) {
        if (prefix && !key.toLowerCase().startsWith(prefix)) continue;
        out.push({ label: key, insert: `${base}${key}`, kind: 'field', hint: describeField(info.field) });
      }
      for (const sys of SYSTEM_GROUP_FIELDS) {
        if (prefix && !sys.key.toLowerCase().startsWith(prefix)) continue;
        out.push({ label: sys.key, insert: `${base}${sys.key}`, kind: 'pipe', hint: sys.hint });
      }
      return out.slice(0, maxItems);
    }

    const prefix = trimmedLeft.toLowerCase();
    const pipeBase = `${draft.slice(0, pipeIdx + 1)} `;
    const pipeCandidates: ITelemetrySuggestion[] = [
      { label: 'count by route', insert: `${pipeBase}count by route`, kind: 'pipe', hint: 'count events per route' },
      { label: 'count by event', insert: `${pipeBase}count by event`, kind: 'pipe', hint: 'count by event name' },
      { label: 'count by time(5m)', insert: `${pipeBase}count by time(5m)`, kind: 'pipe', hint: 'time series (5m buckets)' },
      { label: 'p95(duration) by route', insert: `${pipeBase}p95(duration) by route`, kind: 'pipe', hint: '95th percentile latency' },
      { label: 'avg(duration) by tile', insert: `${pipeBase}avg(duration) by tile`, kind: 'pipe', hint: 'average latency per tile' },
      { label: 'uniq(visitor) by route', insert: `${pipeBase}uniq(visitor) by route`, kind: 'pipe', hint: 'unique daily visitors' },
    ];
    for (const [key, info] of declaredFields) {
      if (info.field.type === 'number') {
        const unit = info.field.unit ? ` (${info.field.unit})` : '';
        pipeCandidates.push(
          { label: `p95(${key}) by route`, insert: `${pipeBase}p95(${key}) by route`, kind: 'pipe', hint: `p95 of ${key}${unit}` },
          { label: `sum(${key}) by route`, insert: `${pipeBase}sum(${key}) by route`, kind: 'pipe', hint: `sum of ${key}${unit}` },
        );
      } else if (info.field.type === 'enum') {
        pipeCandidates.push({ label: `count by ${key}`, insert: `${pipeBase}count by ${key}`, kind: 'pipe', hint: `group by ${key}` });
      }
    }
    return pipeCandidates
      .filter((c) => !prefix || c.label.toLowerCase().startsWith(prefix))
      .slice(0, maxItems);
  }

  // Filter section (before `|`)
  const tokenMatch = /([^\s]*)$/.exec(draft);
  const token = tokenMatch ? tokenMatch[1] : '';
  const beforeToken = draft.slice(0, draft.length - token.length);
  const opMatch = /^([a-zA-Z_][a-zA-Z0-9_.-]*)(=|!=)(.*)$/.exec(token);

  if (opMatch) {
    const [, fieldKey, op, rawVal] = opMatch;
    const valPrefix = rawVal.toLowerCase();

    if (fieldKey === 'event' || fieldKey === 'name') {
      const events = catalog?.events ?? [];
      return events
        .filter((ev) => !valPrefix || ev.name.toLowerCase().includes(valPrefix))
        .slice(0, maxItems)
        .map((ev) => ({
          label: ev.name,
          insert: `${beforeToken}${fieldKey}${op}${ev.name} `,
          kind: 'event' as const,
          hint: ev.description || (ev.stage ? `stage: ${ev.stage}` : undefined),
        }));
    }

    const sysField = SYSTEM_FIELDS.find((f) => f.key === fieldKey);
    if (sysField?.values) {
      return sysField.values
        .filter((v) => !valPrefix || v.toLowerCase().startsWith(valPrefix))
        .map((v) => ({
          label: `${fieldKey}${op}${v}`,
          insert: `${beforeToken}${fieldKey}${op}${v} `,
          kind: 'value' as const,
          hint: sysField.hint,
        }));
    }

    const declared = declaredFields.get(fieldKey);
    if (declared?.field.type === 'enum' && declared.field.values) {
      return declared.field.values
        .filter((v) => !valPrefix || v.toLowerCase().startsWith(valPrefix))
        .slice(0, maxItems)
        .map((v) => ({
          label: `${fieldKey}${op}${v}`,
          insert: `${beforeToken}${fieldKey}${op}${v} `,
          kind: 'value' as const,
          hint: `allowed value (${declared.eventNames[0] ?? 'schema'})`,
        }));
    }

    if (declared?.field.type === 'boolean') {
      return ['true', 'false']
        .filter((v) => !valPrefix || v.startsWith(valPrefix))
        .map((v) => ({
          label: `${fieldKey}${op}${v}`,
          insert: `${beforeToken}${fieldKey}${op}${v} `,
          kind: 'value' as const,
          hint: 'boolean',
        }));
    }

    return [];
  }

  // Typing a field name (or empty at end of input)
  const lower = token.toLowerCase();
  const out: ITelemetrySuggestion[] = [];
  const seen = new Set<string>();

  // Prioritize fields declared on the selected event (or all declared palette/host fields)
  for (const [key, info] of declaredFields) {
    if (lower && !key.toLowerCase().startsWith(lower)) continue;
    seen.add(key);
    const suffix = info.field.type === 'number' ? '>' : '=';
    out.push({
      label: `${key}${suffix}`,
      insert: `${beforeToken}${key}${suffix}`,
      kind: 'field',
      hint: describeField(info.field),
    });
  }

  for (const sys of SYSTEM_FIELDS) {
    if (seen.has(sys.key)) continue;
    if (lower && !sys.key.toLowerCase().startsWith(lower)) continue;
    out.push({
      label: `${sys.key}${sys.suffix}`,
      insert: `${beforeToken}${sys.key}${sys.suffix}`,
      kind: 'field',
      hint: sys.hint,
    });
  }

  return out.slice(0, maxItems);
}
