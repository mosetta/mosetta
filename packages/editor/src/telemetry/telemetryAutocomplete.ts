import type { IProjectTelemetryCatalog, ITelemetryEventSchema, ITelemetryFieldSchema } from '@mosetta/telemetry/schema';

export interface ITelemetrySuggestion {
  readonly label: string;
  readonly insert: string;
  readonly kind: 'event' | 'field' | 'value' | 'pipe';
  readonly hint?: string;
}

const SYSTEM_FIELDS: ReadonlyArray<{ readonly key: string; readonly suffix: string; readonly hint: string; readonly values?: readonly string[] }> = [
  { key: 'last', suffix: '=', hint: 'time range: 30m | 1h | 24h | 7d | 30d | all', values: ['30m', '1h', '6h', '24h', '7d', '30d', 'all'] },
  { key: 'ts', suffix: '>=', hint: 'timestamp: -1h, -24h, or ISO date (2026-11-28)' },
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
  const m = /(?:^|\s)(?:event|name)\s*=\s*([a-zA-Z0-9._:-]+)(?:\s|$)/.exec(filterPart);
  return m ? m[1] : null;
}

/** Return catalog events ordered with connected palette events first, then built-in host events. */
function orderedCatalogEvents(catalog: IProjectTelemetryCatalog | null): Array<{ readonly event: ITelemetryEventSchema; readonly sourceLabel: string }> {
  if (!catalog) return [];
  const paletteItems: Array<{ readonly event: ITelemetryEventSchema; readonly sourceLabel: string }> = [];
  const hostItems: Array<{ readonly event: ITelemetryEventSchema; readonly sourceLabel: string }> = [];
  const seen = new Set<string>();

  for (const group of catalog.groups) {
    const sourceLabel = group.source === 'host'
      ? 'host'
      : group.tileName
        ? `${group.brand}/${group.tileName}`
        : group.brand;
    const target = group.source === 'host' ? hostItems : paletteItems;
    for (const ev of group.events) {
      if (seen.has(ev.name)) continue;
      seen.add(ev.name);
      target.push({ event: ev, sourceLabel });
    }
  }

  for (const ev of catalog.events) {
    if (seen.has(ev.name)) continue;
    seen.add(ev.name);
    hostItems.push({ event: ev, sourceLabel: 'host' });
  }

  return [...paletteItems, ...hostItems];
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
 * Whether the user is mid-token (e.g. typing `ev`, `event=`, `event=tel`, `currency=`, `| count`)
 * so Enter should accept the highlighted completion rather than submitting the form.
 */
export function isMidTokenDraft(draft: string): boolean {
  if (!draft) return false;
  if (/(?:^|\s)[a-zA-Z_][a-zA-Z0-9_.-]*\s*(?:>=|<=|!=|=|>|<)\s*$/.test(draft)) return true;
  if (/\|\s*$/.test(draft)) return true;
  if (/\|\s*.*\bby\s+$/i.test(draft)) return true;
  if (/\s$/.test(draft)) return false;
  return true;
}

/**
 * Compute schema-aware autocomplete suggestions for the tail of a one-line telemetry query.
 * Supports event names (`event=...` with optional whitespace around `=`), enum values (`tab=...`),
 * declared & system fields, and pipe aggregations (`| p95(price) by currency`).
 */
export function computeTelemetrySuggestions(
  draft: string,
  catalog: IProjectTelemetryCatalog | null,
  maxItems = 50,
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
    const pipeCandidates: ITelemetrySuggestion[] = [];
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
    pipeCandidates.push(
      { label: 'count by route', insert: `${pipeBase}count by route`, kind: 'pipe', hint: 'count events per route' },
      { label: 'count by event', insert: `${pipeBase}count by event`, kind: 'pipe', hint: 'count by event name' },
      { label: 'count by time(5m)', insert: `${pipeBase}count by time(5m)`, kind: 'pipe', hint: 'time series (5m buckets)' },
      { label: 'p95(duration) by route', insert: `${pipeBase}p95(duration) by route`, kind: 'pipe', hint: '95th percentile latency' },
      { label: 'avg(duration) by tile', insert: `${pipeBase}avg(duration) by tile`, kind: 'pipe', hint: 'average latency per tile' },
      { label: 'uniq(visitor) by route', insert: `${pipeBase}uniq(visitor) by route`, kind: 'pipe', hint: 'unique daily visitors' },
    );
    return pipeCandidates
      .filter((c) => !prefix || c.label.toLowerCase().startsWith(prefix))
      .slice(0, maxItems);
  }

  // Filter section (before `|`): match trailing `field <op> val` even with spaces around operator
  const kvTail = /(?:^|\s)([a-zA-Z_][a-zA-Z0-9_.-]*)\s*(>=|<=|!=|=|>|<)\s*([^\s]*)$/.exec(draft);
  if (kvTail) {
    const fullMatch = kvTail[0];
    const leadingSpace = fullMatch.startsWith(' ') || fullMatch.startsWith('\t') ? fullMatch[0] : '';
    const [, fieldKey, op, rawVal] = kvTail;
    const beforeKv = draft.slice(0, draft.length - fullMatch.length) + leadingSpace;
    const valPrefix = rawVal.toLowerCase();

    if (fieldKey === 'ts' || fieldKey === 'time') {
      const todayIso = new Date().toISOString().slice(0, 10);
      const candidates = ['-30m', '-1h', '-6h', '-24h', '-7d', '-30d', todayIso];
      return candidates
        .filter((v) => !valPrefix || v.toLowerCase().startsWith(valPrefix))
        .map((v) => ({
          label: `${fieldKey}${op}${v}`,
          insert: `${beforeKv}${fieldKey}${op}${v} `,
          kind: 'value' as const,
          hint: v.startsWith('-') ? 'relative timestamp' : 'UTC date (ISO-8601)',
        }));
    }

    if (fieldKey === 'event' || fieldKey === 'name') {
      const ordered = orderedCatalogEvents(catalog);
      return ordered
        .filter(({ event }) => !valPrefix || event.name.toLowerCase().includes(valPrefix))
        .slice(0, maxItems)
        .map(({ event, sourceLabel }) => ({
          label: event.name,
          insert: `${beforeKv}${fieldKey}${op}${event.name} `,
          kind: 'event' as const,
          hint: event.description ? `[${sourceLabel}] ${event.description}` : `[${sourceLabel}]${event.stage ? ` stage: ${event.stage}` : ''}`,
        }));
    }

    const sysField = SYSTEM_FIELDS.find((f) => f.key === fieldKey);
    if (sysField?.values) {
      return sysField.values
        .filter((v) => !valPrefix || v.toLowerCase().startsWith(valPrefix))
        .map((v) => ({
          label: `${fieldKey}${op}${v}`,
          insert: `${beforeKv}${fieldKey}${op}${v} `,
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
          insert: `${beforeKv}${fieldKey}${op}${v} `,
          kind: 'value' as const,
          hint: `allowed value (${declared.eventNames[0] ?? 'schema'})`,
        }));
    }

    if (declared?.field.type === 'boolean') {
      return ['true', 'false']
        .filter((v) => !valPrefix || v.startsWith(valPrefix))
        .map((v) => ({
          label: `${fieldKey}${op}${v}`,
          insert: `${beforeKv}${fieldKey}${op}${v} `,
          kind: 'value' as const,
          hint: 'boolean',
        }));
    }

    return [];
  }

  // Typing a field name (or empty / trailing space at end of input)
  const tokenMatch = /([^\s]*)$/.exec(draft);
  const token = tokenMatch ? tokenMatch[1] : '';
  const beforeToken = draft.slice(0, draft.length - token.length);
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
