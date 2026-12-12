import { TelemetryQueryError } from './errors';
import { TelemetryQueryMetricParser } from './queryMetricParser';
import { TelemetryQuerySequenceParser } from './querySequenceParser';
import type { IQuerySequenceCursor } from './querySequenceParser';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import {
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_GROUP_BY,
  QUERY_MAX_LIMIT,
  TelemetryQueryFields,
} from './queryTypes';
import type {
  IAggregateMetricSpec,
  IAggregateSortSpec,
  IAggregateSpec,
  IQueryFunnelSpec,
  IQueryToken,
  TQueryFieldRef,
} from './queryTypes';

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
  limitSpecified?: boolean;
  compare?: IAggregateSpec['compare'];
}

/** Parses telemetry `| stats/metrics by ... | sort ... | limit ...` pipe stages. */
export class TelemetryQueryPipeParser {
  private readonly cursor: IQuerySequenceCursor;

  funnel: IQueryFunnelSpec | undefined;

  eventLimit: number | undefined;

  constructor(cursor: IQuerySequenceCursor) {
    this.cursor = cursor;
  }

  parsePipes(): IAggregateSpec | null {
    if (this.cursor.atEnd()) return null;
    const pipeTok = this.cursor.peek();
    if (pipeTok?.kind !== 'pipe') {
      throw new TelemetryQueryError(`Unexpected token "${pipeTok?.value ?? ''}"`, pipeTok?.offset ?? 0);
    }
    if (this.cursor.isWord(this.cursor.peek(1), 'funnel')) {
      this.parseFunnelPipe();
      return null;
    }
    const state: IPipeParseState = { metrics: null, groupBy: [], limit: QUERY_DEFAULT_LIMIT };
    while (!this.cursor.atEnd()) this.parsePipeStage(state);
    return this.finishAggregation(state, pipeTok.offset);
  }

  private parseFunnelPipe(): void {
    this.cursor.consume();
    const head = this.cursor.consume();
    this.funnel = new TelemetryQuerySequenceParser(this.cursor).parseFunnel(head.offset);
    if (!this.cursor.atEnd()) throw new TelemetryQueryError('A funnel must be the only pipe stage', this.cursor.peek()?.offset);
  }

  private finishAggregation(state: IPipeParseState, offset: number): IAggregateSpec | null {
    if (!state.metrics || state.metrics.length === 0) {
      if (state.limitSpecified && !state.sortBy && !state.compare) {
        this.eventLimit = state.limit;
        return null;
      }
      throw new TelemetryQueryError('Pipe query must include an aggregation (e.g. | count by route)', offset);
    }
    return {
      metrics: state.metrics,
      groupBy: state.groupBy,
      ...(state.timeBucketSec !== undefined ? { timeBucketSec: state.timeBucketSec } : {}),
      ...(state.sortBy ? { sortBy: state.sortBy } : {}),
      limit: state.limit,
      ...(state.compare ? { compare: state.compare } : {}),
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
      state.limitSpecified = true;
      return;
    }
    if (cmd === 'compare') {
      if (!state.metrics || state.compare) {
        throw new TelemetryQueryError('"compare" requires an aggregate and can be used once', head.offset);
      }
      this.cursor.consume();
      state.compare = new TelemetryQuerySequenceParser(this.cursor).parseCompare(head.offset);
      return;
    }
    if (state.metrics !== null) {
      throw new TelemetryQueryError('Only one aggregation stage is supported per query', head.offset);
    }
    if (cmd === 'stats') this.cursor.consume();
    state.metrics = new TelemetryQueryMetricParser(this.cursor).parseList(head.offset);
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
}
