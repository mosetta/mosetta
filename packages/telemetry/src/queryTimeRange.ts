import { TelemetryQueryError } from './errors';
import { TelemetryQueryFields } from './queryTypes';
import type { IParsedTelemetryQuery, TQueryFieldRef, TQueryTimeRange } from './queryTypes';

const DURATION_UNIT_SEC: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
};

const MAX_TIME_RANGE_MS = 365 * 86_400_000;

function compactIsoUtc(iso: string): string {
  return iso.replace(/\.\d{3}Z$/, 'Z');
}

export interface IQueryTimeBoundsFallback {
  readonly from?: string;
  readonly to?: string;
  readonly nowMs?: number;
}

export interface IQueryTimeBounds {
  readonly from?: string;
  readonly to?: string;
}

export interface IQueryPipeSplit {
  readonly filter: string;
  readonly pipe: string;
}

/** Parses telemetry query numeric/time operands and rewrites time-range / filter clauses in query text. */
export class TelemetryTimeRangeParser {
  static parseNumericOperand(raw: string, field: TQueryFieldRef, offset: number): number {
    const trimmed = raw.trim();
    const durMatch = /^(-?\d+(?:\.\d+)?)(ms|s)$/i.exec(trimmed);
    if (durMatch) {
      const num = Number(durMatch[1]);
      if (!Number.isFinite(num)) throw new TelemetryQueryError(`Invalid number "${raw}"`, offset);
      return durMatch[2].toLowerCase() === 's' ? num * 1000 : num;
    }
    const num = Number(trimmed);
    if (trimmed === '' || !Number.isFinite(num)) {
      throw new TelemetryQueryError(
        `Field "${TelemetryQueryFields.fieldDisplayKey(field)}" requires a numeric value, got "${raw}"`,
        offset,
      );
    }
    return num;
  }

  static parseIntervalSeconds(raw: string, offset: number): number {
    const m = /^(\d+)(s|m|h|d)$/i.exec(raw.trim());
    if (!m) {
      throw new TelemetryQueryError(`Invalid time interval "${raw}" (expected e.g. 30s, 5m, 1h, 1d)`, offset);
    }
    const sec = Number(m[1]) * DURATION_UNIT_SEC[m[2].toLowerCase()];
    if (!Number.isFinite(sec) || sec < 10 || sec > 86_400) {
      throw new TelemetryQueryError('Time bucket interval must be between 10s and 1d', offset);
    }
    return sec;
  }

  static parseLastRange(raw: string, offset: number): TQueryTimeRange {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'all') return { kind: 'all' };
    const m = /^(\d+)(s|m|h|d)$/.exec(trimmed);
    if (!m) {
      throw new TelemetryQueryError(
        `Invalid last= range "${raw}" (expected e.g. 30m, 1h, 24h, 7d, 30d, or all)`,
        offset,
      );
    }
    const durationMs = Number(m[1]) * DURATION_UNIT_SEC[m[2]] * 1000;
    if (!Number.isFinite(durationMs) || durationMs < 10_000 || durationMs > MAX_TIME_RANGE_MS) {
      throw new TelemetryQueryError('last= range must be between 10s and 365d', offset);
    }
    return { kind: 'relative', durationMs, label: trimmed };
  }

  static parseTimestampOperand(
    raw: string,
    offset: number,
    nowMs: number,
  ): { readonly iso: string; readonly ms: number } {
    const trimmed = raw.trim();
    const rel = /^-(\d+)(s|m|h|d)$/i.exec(trimmed);
    if (rel) {
      const ms = nowMs - Number(rel[1]) * DURATION_UNIT_SEC[rel[2].toLowerCase()] * 1000;
      if (!Number.isFinite(ms)) throw new TelemetryQueryError(`Invalid relative timestamp "${raw}"`, offset);
      return { iso: new Date(ms).toISOString(), ms };
    }
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
    const ms = Date.parse(dateOnly ? `${trimmed}T00:00:00.000Z` : trimmed);
    if (!Number.isFinite(ms)) {
      throw new TelemetryQueryError(
        `Invalid timestamp "${raw}" (expected ISO date/time or relative offset like -1h, -24h)`,
        offset,
      );
    }
    return { iso: new Date(ms).toISOString(), ms };
  }

  /** Split a query string at the first unquoted "|" into trimmed filter and pipe sections. */
  static splitPipe(input: string): IQueryPipeSplit {
    let quote: string | null = null;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === '\'') {
        quote = ch;
      } else if (ch === '|') {
        return { filter: input.slice(0, i).trim(), pipe: input.slice(i).trim() };
      }
    }
    return { filter: input.trim(), pipe: '' };
  }

  static extractFilterPart(input: string): string {
    return TelemetryTimeRangeParser.splitPipe(input).filter;
  }

  static resolveQueryTimeBounds(
    parsed: IParsedTelemetryQuery | null,
    fallback: IQueryTimeBoundsFallback = {},
  ): IQueryTimeBounds {
    if (parsed?.timeRange?.kind === 'all') {
      return { from: undefined, to: undefined };
    }
    if (parsed?.timeRange?.kind === 'relative') {
      const nowMs = fallback.nowMs ?? Date.now();
      return {
        from: new Date(nowMs - parsed.timeRange.durationMs).toISOString(),
        to: fallback.to,
      };
    }
    return { from: fallback.from, to: fallback.to };
  }

  static extractQueryTimeRange(input: string): string | null {
    const filterPart = TelemetryTimeRangeParser.extractFilterPart(input);
    if (!filterPart) return null;
    const lastMatch = /(?:^|\s)last\s*=\s*([a-zA-Z0-9]+)(?=\s|$)/i.exec(filterPart);
    if (lastMatch) return lastMatch[1].toLowerCase();
    if (/(?:^|\s)(?:ts|time)\s*(?:>=|<=|>|<|=|!=)\s*\S+/i.test(filterPart)) return 'custom';
    return null;
  }

  static setQueryTimeRange(current: string, range: string): string {
    const { filter, pipe } = TelemetryTimeRangeParser.splitPipe(current);
    const cleanedFilter = filter
      .replace(/(?:^|\s)last\s*=\s*\S+/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const token = `last=${range.trim()}`;
    const nextFilter = cleanedFilter ? `${token} ${cleanedFilter}` : token;
    return pipe ? `${nextFilter} ${pipe}` : nextFilter;
  }

  static pinQueryTimeRange(current: string, fromIso: string, toIso: string): string {
    const { filter, pipe } = TelemetryTimeRangeParser.splitPipe(current);
    const cleanedFilter = filter
      .replace(/(?:^|\s)last\s*=\s*\S+/gi, ' ')
      .replace(/(?:^|\s)(?:ts|time)\s*(?:>=|<=|>|<|=|!=)\s*(?:"[^"]*"|'[^']*'|\S+)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const pinned = `ts>=${compactIsoUtc(fromIso)} ts<=${compactIsoUtc(toIso)}`;
    const nextFilter = cleanedFilter ? `${pinned} ${cleanedFilter}` : pinned;
    return pipe ? `${nextFilter} ${pipe}` : nextFilter;
  }

  static formatQueryValue(value: string): string {
    if (!value) return '""';
    if (/[\s()|,=><"'!]/.test(value)) {
      return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return value;
  }

  static appendQueryFilter(current: string, field: string, value: string): string {
    const term = `${field}=${TelemetryTimeRangeParser.formatQueryValue(value)}`;
    const { filter, pipe } = TelemetryTimeRangeParser.splitPipe(current);
    if (filter.split(/\s+/).includes(term)) return current.trim();
    const nextFilter = filter ? `${filter} ${term}` : term;
    return pipe ? `${nextFilter} ${pipe}` : nextFilter;
  }
}
