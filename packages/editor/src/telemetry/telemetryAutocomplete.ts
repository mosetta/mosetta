import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import {
  DEFAULT_PIPE_TEMPLATES,
  RELATIVE_TIME_VALUES,
  SYSTEM_FIELDS,
  SYSTEM_GROUP_FIELDS,
  TelemetryCatalogIndex,
  type IDeclaredFieldInfo,
} from './telemetryAutocompleteData';

export interface ITelemetrySuggestion {
  readonly label: string;
  readonly insert: string;
  readonly kind: 'event' | 'field' | 'value' | 'pipe';
  readonly hint?: string;
}

interface IFilterValueContext {
  readonly fieldKey: string;
  readonly op: string;
  readonly beforeKv: string;
  readonly valPrefix: string;
  readonly catalog: IProjectTelemetryCatalog | null;
  readonly declaredFields: Map<string, IDeclaredFieldInfo>;
  readonly maxItems: number;
}

/**
 * Schema-aware autocomplete engine for one-line Mosetta telemetry queries.
 * Supports event names, declared & system fields, enum/boolean/time values, and pipe aggregations.
 */
export class QueryAutocompleteEngine {
  /**
   * Whether the user is mid-token (e.g. typing `ev`, `event=`, `event=tel`, `currency=`, `| count`)
   * so Enter should accept the highlighted completion rather than submitting the form.
   */
  static isMidToken(draft: string): boolean {
    if (!draft) return false;
    if (/(?:^|\s)[a-zA-Z_][a-zA-Z0-9_.-]*\s*(?:>=|<=|!=|=|>|<)\s*$/.test(draft)) return true;
    if (/\|\s*$/.test(draft)) return true;
    if (/\|\s*.*\bby\s+$/i.test(draft)) return true;
    return !/\s$/.test(draft);
  }

  /** Compute schema-aware autocomplete suggestions for the tail of a one-line telemetry query. */
  suggest(
    draft: string,
    catalog: IProjectTelemetryCatalog | null,
    maxItems = 50,
  ): ITelemetrySuggestion[] {
    const pipeIdx = draft.indexOf('|');
    const filterPart = pipeIdx >= 0 ? draft.slice(0, pipeIdx) : draft;
    const selectedEvent = TelemetryCatalogIndex.extractSelectedEventName(filterPart);
    const declaredFields = TelemetryCatalogIndex.collectDeclaredFields(catalog, selectedEvent);

    if (pipeIdx >= 0) {
      return this.suggestAfterPipe({ draft, pipeIdx, declaredFields, maxItems });
    }

    const kvTail = /(?:^|\s)([a-zA-Z_][a-zA-Z0-9_.-]*)\s*(>=|<=|!=|=|>|<)\s*([^\s]*)$/.exec(draft);
    if (kvTail) {
      const fullMatch = kvTail[0];
      const leadingSpace = fullMatch.startsWith(' ') || fullMatch.startsWith('\t') ? fullMatch[0] : '';
      const [, fieldKey, op, rawVal] = kvTail;
      const beforeKv = draft.slice(0, draft.length - fullMatch.length) + leadingSpace;
      return this.suggestFilterValue({
        fieldKey,
        op,
        beforeKv,
        valPrefix: rawVal.toLowerCase(),
        catalog,
        declaredFields,
        maxItems,
      });
    }

    return this.suggestFieldNames(draft, declaredFields, maxItems);
  }

  private suggestAfterPipe(options: {
    readonly draft: string;
    readonly pipeIdx: number;
    readonly declaredFields: Map<string, IDeclaredFieldInfo>;
    readonly maxItems: number;
  }): ITelemetrySuggestion[] {
    const { draft, pipeIdx, declaredFields, maxItems } = options;
    const afterPipe = draft.slice(pipeIdx + 1);
    const byMatch = /\bby\s+([^\s]*)$/i.exec(afterPipe);
    if (byMatch) {
      const prefix = byMatch[1].toLowerCase();
      const base = draft.slice(0, draft.length - byMatch[1].length);
      return this.suggestGroupBy({ base, prefix, declaredFields, maxItems });
    }
    const prefix = afterPipe.trimStart().toLowerCase();
    const pipeBase = `${draft.slice(0, pipeIdx + 1)} `;
    return this.suggestPipeAggregations({ pipeBase, prefix, declaredFields, maxItems });
  }

  private suggestGroupBy(options: {
    readonly base: string;
    readonly prefix: string;
    readonly declaredFields: Map<string, IDeclaredFieldInfo>;
    readonly maxItems: number;
  }): ITelemetrySuggestion[] {
    const { base, prefix, declaredFields, maxItems } = options;
    const out: ITelemetrySuggestion[] = [];
    for (const [key, info] of declaredFields) {
      if (prefix && !key.toLowerCase().startsWith(prefix)) continue;
      out.push({ label: key, insert: `${base}${key}`, kind: 'field', hint: TelemetryCatalogIndex.describeField(info.field) });
    }
    for (const sys of SYSTEM_GROUP_FIELDS) {
      if (prefix && !sys.key.toLowerCase().startsWith(prefix)) continue;
      out.push({ label: sys.key, insert: `${base}${sys.key}`, kind: 'pipe', hint: sys.hint });
    }
    return out.slice(0, maxItems);
  }

  private suggestPipeAggregations(options: {
    readonly pipeBase: string;
    readonly prefix: string;
    readonly declaredFields: Map<string, IDeclaredFieldInfo>;
    readonly maxItems: number;
  }): ITelemetrySuggestion[] {
    const { pipeBase, prefix, declaredFields, maxItems } = options;
    const candidates: ITelemetrySuggestion[] = [];
    for (const [key, info] of declaredFields) {
      if (info.field.type === 'number') {
        const unit = info.field.unit ? ` (${info.field.unit})` : '';
        candidates.push(
          { label: `p95(${key}) by route`, insert: `${pipeBase}p95(${key}) by route`, kind: 'pipe', hint: `p95 of ${key}${unit}` },
          { label: `sum(${key}) by route`, insert: `${pipeBase}sum(${key}) by route`, kind: 'pipe', hint: `sum of ${key}${unit}` },
        );
      } else if (info.field.type === 'enum') {
        candidates.push({ label: `count by ${key}`, insert: `${pipeBase}count by ${key}`, kind: 'pipe', hint: `group by ${key}` });
      }
    }
    for (const tpl of DEFAULT_PIPE_TEMPLATES) {
      candidates.push({ label: tpl.label, insert: `${pipeBase}${tpl.expression}`, kind: 'pipe', hint: tpl.hint });
    }
    return candidates.filter((c) => !prefix || c.label.toLowerCase().startsWith(prefix)).slice(0, maxItems);
  }

  private suggestFilterValue(ctx: IFilterValueContext): ITelemetrySuggestion[] {
    if (ctx.fieldKey === 'ts' || ctx.fieldKey === 'time') return this.suggestTimeValues(ctx);
    if (ctx.fieldKey === 'event' || ctx.fieldKey === 'name') return this.suggestEventNames(ctx);

    const sysField = SYSTEM_FIELDS.find((f) => f.key === ctx.fieldKey);
    if (sysField?.values) {
      return this.buildValueSuggestions(ctx, sysField.values, sysField.hint);
    }

    const declared = ctx.declaredFields.get(ctx.fieldKey);
    if (declared?.field.type === 'enum' && declared.field.values) {
      const hint = `allowed value (${declared.eventNames[0] ?? 'schema'})`;
      return this.buildValueSuggestions(ctx, declared.field.values, hint).slice(0, ctx.maxItems);
    }
    if (declared?.field.type === 'boolean') {
      return this.buildValueSuggestions(ctx, ['true', 'false'], 'boolean');
    }
    return [];
  }

  private suggestTimeValues(ctx: IFilterValueContext): ITelemetrySuggestion[] {
    const todayIso = new Date().toISOString().slice(0, 10);
    const candidates = [...RELATIVE_TIME_VALUES, todayIso];
    return candidates
      .filter((v) => !ctx.valPrefix || v.toLowerCase().startsWith(ctx.valPrefix))
      .map((v) => ({
        label: `${ctx.fieldKey}${ctx.op}${v}`,
        insert: `${ctx.beforeKv}${ctx.fieldKey}${ctx.op}${v} `,
        kind: 'value' as const,
        hint: v.startsWith('-') ? 'relative timestamp' : 'UTC date (ISO-8601)',
      }));
  }

  private suggestEventNames(ctx: IFilterValueContext): ITelemetrySuggestion[] {
    return TelemetryCatalogIndex.orderedEvents(ctx.catalog)
      .filter(({ event }) => !ctx.valPrefix || event.name.toLowerCase().includes(ctx.valPrefix))
      .slice(0, ctx.maxItems)
      .map(({ event, sourceLabel }) => ({
        label: event.name,
        insert: `${ctx.beforeKv}${ctx.fieldKey}${ctx.op}${event.name} `,
        kind: 'event' as const,
        hint: TelemetryCatalogIndex.formatEventHint(event, sourceLabel),
      }));
  }

  private buildValueSuggestions(
    ctx: IFilterValueContext,
    values: readonly string[],
    hint: string,
  ): ITelemetrySuggestion[] {
    return values
      .filter((v) => !ctx.valPrefix || v.toLowerCase().startsWith(ctx.valPrefix))
      .map((v) => ({
        label: `${ctx.fieldKey}${ctx.op}${v}`,
        insert: `${ctx.beforeKv}${ctx.fieldKey}${ctx.op}${v} `,
        kind: 'value' as const,
        hint,
      }));
  }

  private suggestFieldNames(
    draft: string,
    declaredFields: Map<string, IDeclaredFieldInfo>,
    maxItems: number,
  ): ITelemetrySuggestion[] {
    const tokenMatch = /([^\s]*)$/.exec(draft);
    const token = tokenMatch ? tokenMatch[1] : '';
    const beforeToken = draft.slice(0, draft.length - token.length);
    const lower = token.toLowerCase();
    const out: ITelemetrySuggestion[] = [];
    const seen = new Set<string>();

    for (const [key, info] of declaredFields) {
      if (lower && !key.toLowerCase().startsWith(lower)) continue;
      seen.add(key);
      const suffix = info.field.type === 'number' ? '>' : '=';
      out.push({ label: `${key}${suffix}`, insert: `${beforeToken}${key}${suffix}`, kind: 'field', hint: TelemetryCatalogIndex.describeField(info.field) });
    }
    for (const sys of SYSTEM_FIELDS) {
      if (seen.has(sys.key)) continue;
      if (lower && !sys.key.toLowerCase().startsWith(lower)) continue;
      out.push({ label: `${sys.key}${sys.suffix}`, insert: `${beforeToken}${sys.key}${sys.suffix}`, kind: 'field', hint: sys.hint });
    }
    return out.slice(0, maxItems);
  }
}

const DEFAULT_ENGINE = new QueryAutocompleteEngine();

/** @deprecated Use QueryAutocompleteEngine.isMidToken(draft) instead. */
export function isMidTokenDraft(draft: string): boolean {
  return QueryAutocompleteEngine.isMidToken(draft);
}

/** @deprecated Use new QueryAutocompleteEngine().suggest(draft, catalog, maxItems) instead. */
export function computeTelemetrySuggestions(
  draft: string,
  catalog: IProjectTelemetryCatalog | null,
  maxItems = 50,
): ITelemetrySuggestion[] {
  return DEFAULT_ENGINE.suggest(draft, catalog, maxItems);
}
