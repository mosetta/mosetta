import { TelemetryQueryError } from './errors';
import { TelemetryQuerySequenceParser } from './querySequenceParser';
import type { IQuerySequenceCursor } from './querySequenceParser';
import { NUMERIC_SYSTEM_FIELDS, QUERY_MAX_METRICS, TelemetryQueryFields } from './queryTypes';
import type { IAggregateMetricSpec, IQueryToken, TAggregateFn } from './queryTypes';

const ZERO_ARG_FNS: Readonly<Record<string, TAggregateFn>> = {
  count: 'count',
  traces: 'traces',
  visitors: 'visitors',
  errors: 'errors',
  error_rate: 'error_rate',
};

const FIELD_FNS: Readonly<Record<string, TAggregateFn>> = {
  p50: 'p50',
  p95: 'p95',
  p99: 'p99',
  avg: 'avg',
  min: 'min',
  max: 'max',
  sum: 'sum',
  uniq: 'uniq',
};

function addMetric(metrics: IAggregateMetricSpec[], metric: IAggregateMetricSpec): void {
  const taken = new Set(metrics.map((previous) => previous.alias));
  if (!taken.has(metric.alias)) {
    metrics.push(metric);
    return;
  }
  let suffix = 2;
  while (taken.has(`${metric.alias}_${suffix}`)) suffix++;
  metrics.push({ ...metric, alias: `${metric.alias}_${suffix}` });
}

export class TelemetryQueryMetricParser {
  private readonly cursor: IQuerySequenceCursor;

  constructor(cursor: IQuerySequenceCursor) {
    this.cursor = cursor;
  }

  parseList(offset: number): IAggregateMetricSpec[] {
    const metrics: IAggregateMetricSpec[] = [];
    while (!this.cursor.atEnd() && this.cursor.peek()?.kind !== 'pipe') {
      const next = this.cursor.peek();
      if (this.cursor.isWord(next, 'by') || this.cursor.isWord(next, 'sort') || this.cursor.isWord(next, 'limit')) break;
      if (metrics.length > 0) {
        if (next?.kind !== 'comma') break;
        this.cursor.consume();
      }
      if (metrics.length >= QUERY_MAX_METRICS) {
        throw new TelemetryQueryError(`At most ${QUERY_MAX_METRICS} metrics are allowed per query`, next?.offset ?? offset);
      }
      addMetric(metrics, this.parseMetric());
    }
    if (metrics.length === 0) throw new TelemetryQueryError('Expected an aggregate metric, e.g. count or p95(duration)', offset);
    return metrics;
  }

  private parseMetric(): IAggregateMetricSpec {
    const tok = this.cursor.peek();
    if (tok?.kind !== 'word') throw new TelemetryQueryError('Expected metric name', tok?.offset ?? 0);
    this.cursor.consume();
    const fn = tok.value.toLowerCase();
    if (fn === 'count_if') {
      const { filter, label } = new TelemetryQuerySequenceParser(this.cursor).parseFilterArgument(tok.offset);
      return { fn, filter, alias: fn, label: `${fn}(${label})`, unit: 'count' };
    }
    if (Object.hasOwn(ZERO_ARG_FNS, fn)) {
      if (this.cursor.peek()?.kind === 'lparen' && this.cursor.peek(1)?.kind === 'rparen') {
        this.cursor.consume();
        this.cursor.consume();
      }
      return { fn: ZERO_ARG_FNS[fn], alias: fn, label: fn, unit: fn === 'error_rate' ? 'percent' : 'count' };
    }
    if (Object.hasOwn(FIELD_FNS, fn)) return this.parseFieldMetric(tok, FIELD_FNS[fn]);
    throw new TelemetryQueryError(`Unknown metric "${tok.value}"`, tok.offset);
  }

  private parseFieldMetric(tok: IQueryToken, fn: TAggregateFn): IAggregateMetricSpec {
    if (this.cursor.peek()?.kind !== 'lparen') {
      throw new TelemetryQueryError(`Metric "${fn}" requires a field, e.g. ${fn}(duration)`, tok.offset);
    }
    this.cursor.consume();
    const fieldTok = this.cursor.peek();
    if (fieldTok?.kind !== 'word') throw new TelemetryQueryError(`Expected field inside ${fn}(...)`, tok.offset);
    this.cursor.consume();
    if (this.cursor.peek()?.kind !== 'rparen') {
      throw new TelemetryQueryError(`Missing ")" after ${fn}(${fieldTok.value}`, tok.offset);
    }
    this.cursor.consume();
    const field = TelemetryQueryFields.resolveQueryField(fieldTok.value, fieldTok.offset);
    if (fn !== 'uniq' && field.kind === 'system' && !NUMERIC_SYSTEM_FIELDS.has(field.field)) {
      throw new TelemetryQueryError(
        `Metric "${fn}" requires a numeric field (duration, status, or attrs.<key>)`,
        fieldTok.offset,
      );
    }
    const disp = TelemetryQueryFields.fieldDisplayKey(field);
    return {
      fn,
      field,
      alias: `${fn}_${disp.replace(/[^a-zA-Z0-9_]/g, '_')}`,
      label: `${fn}(${disp})`,
      unit: fn !== 'uniq' && field.kind === 'system' && field.field === 'durationMs' ? 'ms' : 'count',
    };
  }
}
