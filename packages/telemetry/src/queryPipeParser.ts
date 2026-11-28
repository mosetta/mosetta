import { TelemetryQueryError } from './errors';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import {
  NUMERIC_SYSTEM_FIELDS,
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_GROUP_BY,
  QUERY_MAX_LIMIT,
  QUERY_MAX_METRICS,
  TelemetryQueryFields,
} from './queryTypes';
import type {
  IAggregateMetricSpec,
  IAggregateSortSpec,
  IAggregateSpec,
  IQueryToken,
  TAggregateFn,
  TQueryFieldRef,
} from './queryTypes';

const ZERO_ARG_FNS: Readonly<Record<string, TAggregateFn>> = {
  count: 'count',
  traces: 'traces',
  visitors: 'visitors',
  errors: 'errors',
};

const FIELD_FNS: Readonly<Record<string, TAggregateFn>> = {
  p50: 'p50',
  p95: 'p95',
  avg: 'avg',
  min: 'min',
  max: 'max',
  sum: 'sum',
};

export interface IQueryTokenCursor {
  peek(delta?: number): IQueryToken | undefined;
  consume(): IQueryToken;
  atEnd(): boolean;
  isWord(tok: IQueryToken | undefined, expected: string): boolean;
}

interface IPipeParseState {
  metrics: IAggregateMetricSpec[] | null;
  groupBy: TQueryFieldRef[];
  timeBucketSec?: number;
  sortBy?: IAggregateSortSpec;
  limit: number;
}

/** Parses telemetry `| stats/metrics by ... | sort ... | limit ...` pipe stages. */
export class TelemetryQueryPipeParser {
  private readonly cursor: IQueryTokenCursor;

  constructor(cursor: IQueryTokenCursor) {
    this.cursor = cursor;
  }

  parsePipes(): IAggregateSpec | null {
    if (this.cursor.atEnd()) return null;
    const pipeTok = this.cursor.peek();
    if (pipeTok?.kind !== 'pipe') {
      throw new TelemetryQueryError(`Unexpected token "${pipeTok?.value ?? ''}"`, pipeTok?.offset ?? 0);
    }
    const state: IPipeParseState = { metrics: null, groupBy: [], limit: QUERY_DEFAULT_LIMIT };
    while (!this.cursor.atEnd()) this.parsePipeStage(state);
    if (!state.metrics || state.metrics.length === 0) {
      throw new TelemetryQueryError('Pipe query must include an aggregation (e.g. | count by route)', pipeTok.offset);
    }
    return {
      metrics: state.metrics,
      groupBy: state.groupBy,
      ...(state.timeBucketSec !== undefined ? { timeBucketSec: state.timeBucketSec } : {}),
      ...(state.sortBy ? { sortBy: state.sortBy } : {}),
      limit: state.limit,
    };
  }

  private expectWord(message: string, offset: number): IQueryToken {
    const tok = this.cursor.peek();
    if (!tok || tok.kind !== 'word') throw new TelemetryQueryError(message, offset);
    return this.cursor.consume();
  }

  private expectKind(kind: IQueryToken['kind'], message: string, offset: number): IQueryToken {
    const tok = this.cursor.peek();
    if (tok?.kind !== kind) throw new TelemetryQueryError(message, offset);
    return this.cursor.consume();
  }

  private parsePipeStage(state: IPipeParseState): void {
    const p = this.cursor.consume();
    if (p.kind !== 'pipe') throw new TelemetryQueryError(`Expected "|" before "${p.value}"`, p.offset);
    const head = this.cursor.peek();
    if (!head || head.kind !== 'word') throw new TelemetryQueryError('Expected command after "|"', p.offset);

    const cmd = head.value.toLowerCase();
    if (cmd === 'sort') {
      this.cursor.consume();
      state.sortBy = this.parseSortArgs(head.offset);
      return;
    }
    if (cmd === 'limit') {
      this.cursor.consume();
      state.limit = this.parseLimitArgs(head.offset);
      return;
    }
    if (state.metrics !== null) {
      throw new TelemetryQueryError('Only one aggregation stage is supported per query', head.offset);
    }
    if (cmd === 'stats') this.cursor.consume();
    state.metrics = this.parseMetricList(head.offset);
    const grouped = this.parseGroupByClause();
    state.groupBy = grouped.groupBy;
    state.timeBucketSec = grouped.timeBucketSec;
    const mods = this.parseInlineModifiers();
    if (mods.sortBy) state.sortBy = mods.sortBy;
    if (mods.limit !== undefined) state.limit = mods.limit;
  }

  private parseSortArgs(offset: number): IAggregateSortSpec {
    const colTok = this.expectWord('Expected column name after "sort"', offset);
    let dir: 'asc' | 'desc' = 'desc';
    const dirTok = this.cursor.peek();
    if (this.cursor.isWord(dirTok, 'asc')) {
      this.cursor.consume();
      dir = 'asc';
    } else if (this.cursor.isWord(dirTok, 'desc')) {
      this.cursor.consume();
    }
    return { column: colTok.value, dir };
  }

  private parseLimitArgs(offset: number): number {
    const numTok = this.cursor.peek();
    if (!numTok || numTok.kind !== 'word' || !/^\d+$/.test(numTok.value)) {
      throw new TelemetryQueryError('Expected positive integer after "limit"', offset);
    }
    this.cursor.consume();
    const n = Number(numTok.value);
    if (n < 1 || n > QUERY_MAX_LIMIT) {
      throw new TelemetryQueryError(`Limit must be between 1 and ${QUERY_MAX_LIMIT}`, numTok.offset);
    }
    return n;
  }

  private parseMetricList(stageOffset: number): IAggregateMetricSpec[] {
    const metrics: IAggregateMetricSpec[] = [];
    while (!this.cursor.atEnd() && this.cursor.peek()?.kind !== 'pipe') {
      const next = this.cursor.peek();
      if (this.cursor.isWord(next, 'by') || this.cursor.isWord(next, 'sort') || this.cursor.isWord(next, 'limit')) break;
      if (metrics.length > 0 && !this.consumeCommaIfPresent()) break;
      if (metrics.length >= QUERY_MAX_METRICS) {
        throw new TelemetryQueryError(`At most ${QUERY_MAX_METRICS} metrics are allowed per query`, this.cursor.peek()?.offset ?? stageOffset);
      }
      metrics.push(this.parseMetric());
    }
    if (metrics.length === 0) {
      throw new TelemetryQueryError('Expected metric (count, traces, visitors, errors, p50, p95, avg, min, max, sum)', stageOffset);
    }
    return metrics;
  }

  private parseGroupByClause(): { readonly groupBy: TQueryFieldRef[]; readonly timeBucketSec?: number } {
    const groupBy: TQueryFieldRef[] = [];
    let timeBucketSec: number | undefined;
    if (!this.cursor.isWord(this.cursor.peek(), 'by')) return { groupBy, timeBucketSec };
    const byTok = this.cursor.consume();
    let count = 0;
    while (!this.cursor.atEnd() && this.cursor.peek()?.kind !== 'pipe') {
      const next = this.cursor.peek();
      if (this.cursor.isWord(next, 'sort') || this.cursor.isWord(next, 'limit')) break;
      if (count > 0 && !this.consumeCommaIfPresent()) break;
      timeBucketSec = this.parseGroupByItem(groupBy, byTok.offset, timeBucketSec);
      count++;
    }
    if (count === 0) throw new TelemetryQueryError('Expected field or time(...) after "by"', byTok.offset);
    return { groupBy, timeBucketSec };
  }

  private consumeCommaIfPresent(): boolean {
    if (this.cursor.peek()?.kind !== 'comma') return false;
    this.cursor.consume();
    return true;
  }

  private parseGroupByItem(
    groupBy: TQueryFieldRef[],
    byOffset: number,
    currentBucketSec: number | undefined,
  ): number | undefined {
    const tok = this.expectWord('Expected field or time(...) after "by"', byOffset);
    if (tok.value.toLowerCase() === 'time' && this.cursor.peek()?.kind === 'lparen') {
      this.cursor.consume();
      const intervalTok = this.expectWord('Expected interval inside time(...), e.g. time(5m)', tok.offset);
      this.expectKind('rparen', 'Missing ")" after time interval', tok.offset);
      return TelemetryTimeRangeParser.parseIntervalSeconds(intervalTok.value, intervalTok.offset);
    }
    if (groupBy.length >= QUERY_MAX_GROUP_BY) {
      throw new TelemetryQueryError(`At most ${QUERY_MAX_GROUP_BY} group-by fields are allowed`, tok.offset);
    }
    groupBy.push(TelemetryQueryFields.resolveQueryField(tok.value, tok.offset));
    return currentBucketSec;
  }

  private parseInlineModifiers(): { readonly sortBy?: IAggregateSortSpec; readonly limit?: number } {
    let sortBy: IAggregateSortSpec | undefined;
    let limit: number | undefined;
    while (!this.cursor.atEnd() && this.cursor.peek()?.kind !== 'pipe') {
      if (this.cursor.isWord(this.cursor.peek(), 'sort')) {
        sortBy = this.parseSortArgs(this.cursor.consume().offset);
      } else if (this.cursor.isWord(this.cursor.peek(), 'limit')) {
        limit = this.parseLimitArgs(this.cursor.consume().offset);
      } else {
        const bad = this.cursor.peek()!;
        throw new TelemetryQueryError(`Unexpected token "${bad.value}" in aggregation stage`, bad.offset);
      }
    }
    return { sortBy, limit };
  }

  private parseMetric(): IAggregateMetricSpec {
    const tok = this.expectWord('Expected metric name', this.cursor.peek()?.offset ?? 0);
    const fnRaw = tok.value.toLowerCase();
    if (fnRaw in ZERO_ARG_FNS) {
      if (this.cursor.peek()?.kind === 'lparen' && this.cursor.peek(1)?.kind === 'rparen') {
        this.cursor.consume();
        this.cursor.consume();
      }
      const fn = ZERO_ARG_FNS[fnRaw];
      return { fn, alias: fn, label: fn, unit: 'count' };
    }
    if (fnRaw in FIELD_FNS) return this.parseFieldMetric(tok, FIELD_FNS[fnRaw], fnRaw);
    throw new TelemetryQueryError(
      `Unknown metric "${tok.value}" (expected count, traces, visitors, errors, p50, p95, avg, min, max, sum)`,
      tok.offset,
    );
  }

  private parseFieldMetric(tok: IQueryToken, fn: TAggregateFn, fnRaw: string): IAggregateMetricSpec {
    this.expectKind('lparen', `Metric "${fnRaw}" requires a field, e.g. ${fnRaw}(duration)`, tok.offset);
    const fieldTok = this.expectWord(`Expected numeric field inside ${fnRaw}(...)`, tok.offset);
    this.expectKind('rparen', `Missing ")" after ${fnRaw}(${fieldTok.value}`, tok.offset);
    const field = TelemetryQueryFields.resolveQueryField(fieldTok.value, fieldTok.offset);
    if (field.kind === 'system' && !NUMERIC_SYSTEM_FIELDS.has(field.field)) {
      throw new TelemetryQueryError(
        `Metric "${fnRaw}" requires a numeric field (duration, status, or data.<key>)`,
        fieldTok.offset,
      );
    }
    const disp = TelemetryQueryFields.fieldDisplayKey(field);
    return {
      fn,
      field,
      alias: `${fn}_${disp.replace(/[^a-zA-Z0-9_]/g, '_')}`,
      label: `${fn}(${disp})`,
      unit: field.kind === 'system' && field.field === 'durationMs' ? 'ms' : 'count',
    };
  }
}
