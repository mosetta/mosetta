import { isValidAttrKey } from './sanitize';
import type {
  IAggregateColumn,
  IAggregateResult,
  ITelemetryEvent,
} from './types';

export type TSystemQueryField
  = | 'level'
    | 'kind'
    | 'stage'
    | 'name'
    | 'route'
    | 'path'
    | 'host'
    | 'pageId'
    | 'traceId'
    | 'visitorHash'
    | 'tileName'
    | 'tileBrand'
    | 'tileVersion'
    | 'tileSide'
    | 'nodeId'
    | 'statusCode'
    | 'durationMs'
    | 'errorFingerprint'
    | 'message'
    | 'ts';

export type TQueryFieldRef
  = | { readonly kind: 'system'; readonly field: TSystemQueryField }
    | { readonly kind: 'attr'; readonly key: string };

export type TCompareOp = '=' | '!=' | '>' | '>=' | '<' | '<=';

export type TQueryTimeRange
  = | { readonly kind: 'relative'; readonly durationMs: number; readonly label: string }
    | { readonly kind: 'all' };

export type TFilterNode
  = | { readonly type: 'and'; readonly items: readonly TFilterNode[] }
    | { readonly type: 'or'; readonly items: readonly TFilterNode[] }
    | { readonly type: 'not'; readonly item: TFilterNode }
    | {
      readonly type: 'compare';
      readonly field: TQueryFieldRef;
      readonly op: TCompareOp;
      readonly value: string;
      readonly numericValue?: number;
      readonly timestampIso?: string;
      readonly timestampMs?: number;
    }
    | { readonly type: 'exists'; readonly field: TQueryFieldRef }
    | { readonly type: 'text'; readonly value: string };

export type TAggregateFn = 'count' | 'traces' | 'visitors' | 'errors' | 'p50' | 'p95' | 'avg' | 'min' | 'max' | 'sum';

export interface IAggregateMetricSpec {
  readonly fn: TAggregateFn;
  readonly field?: TQueryFieldRef;
  readonly alias: string;
  readonly label: string;
  readonly unit: 'ms' | 'count';
}

export interface IAggregateSpec {
  readonly metrics: readonly IAggregateMetricSpec[];
  readonly groupBy: readonly TQueryFieldRef[];
  readonly timeBucketSec?: number;
  readonly sortBy?: { readonly column: string; readonly dir: 'asc' | 'desc' };
  readonly limit: number;
}

export interface IParsedTelemetryQuery {
  readonly raw: string;
  readonly filter: TFilterNode | null;
  readonly aggregate: IAggregateSpec | null;
  readonly timeRange?: TQueryTimeRange;
  readonly hasTsFilter?: boolean;
}

export type TTelemetryQueryParseResult
  = | { readonly ok: true; readonly query: IParsedTelemetryQuery }
    | { readonly ok: false; readonly error: string; readonly offset: number };

export class TelemetryQueryError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(message);
    this.name = 'TelemetryQueryError';
    this.offset = offset;
  }
}

const SYSTEM_ALIASES: Record<string, TSystemQueryField> = {
  level: 'level',
  kind: 'kind',
  stage: 'stage',
  event: 'name',
  name: 'name',
  route: 'route',
  path: 'path',
  host: 'host',
  page: 'pageId',
  pageid: 'pageId',
  page_id: 'pageId',
  trace: 'traceId',
  traceid: 'traceId',
  trace_id: 'traceId',
  visitor: 'visitorHash',
  visitorhash: 'visitorHash',
  visitor_hash: 'visitorHash',
  tile: 'tileName',
  tilename: 'tileName',
  tile_name: 'tileName',
  brand: 'tileBrand',
  tilebrand: 'tileBrand',
  tile_brand: 'tileBrand',
  version: 'tileVersion',
  tileversion: 'tileVersion',
  tile_version: 'tileVersion',
  side: 'tileSide',
  tileside: 'tileSide',
  tile_side: 'tileSide',
  node: 'nodeId',
  nodeid: 'nodeId',
  node_id: 'nodeId',
  status: 'statusCode',
  statuscode: 'statusCode',
  status_code: 'statusCode',
  duration: 'durationMs',
  durationms: 'durationMs',
  duration_ms: 'durationMs',
  error: 'errorFingerprint',
  fingerprint: 'errorFingerprint',
  errorfingerprint: 'errorFingerprint',
  error_fingerprint: 'errorFingerprint',
  msg: 'message',
  message: 'message',
  ts: 'ts',
  time: 'ts',
};

const SYSTEM_CLICKHOUSE_COL: Record<TSystemQueryField, string> = {
  level: 'level',
  kind: 'kind',
  stage: 'stage',
  name: 'name',
  route: 'route',
  path: 'path',
  host: 'host',
  pageId: 'page_id',
  traceId: 'trace_id',
  visitorHash: 'visitor_hash',
  tileName: 'tile_name',
  tileBrand: 'tile_brand',
  tileVersion: 'tile_version',
  tileSide: 'tile_side',
  nodeId: 'node_id',
  statusCode: 'status_code',
  durationMs: 'duration_ms',
  errorFingerprint: 'error_fingerprint',
  message: 'message',
  ts: 'ts',
};

const SYSTEM_DISPLAY_KEY: Record<TSystemQueryField, string> = {
  level: 'level',
  kind: 'kind',
  stage: 'stage',
  name: 'event',
  route: 'route',
  path: 'path',
  host: 'host',
  pageId: 'page',
  traceId: 'trace',
  visitorHash: 'visitor',
  tileName: 'tile',
  tileBrand: 'brand',
  tileVersion: 'version',
  tileSide: 'side',
  nodeId: 'node',
  statusCode: 'status',
  durationMs: 'duration',
  errorFingerprint: 'error',
  message: 'message',
  ts: 'ts',
};

const NUMERIC_SYSTEM_FIELDS = new Set<TSystemQueryField>(['statusCode', 'durationMs']);

export const TELEMETRY_QUERY_FIELDS: readonly string[] = [
  'last',
  'ts',
  'level',
  'event',
  'stage',
  'kind',
  'route',
  'path',
  'status',
  'duration',
  'tile',
  'brand',
  'side',
  'trace',
  'host',
  'page',
  'msg',
  'data.<key>',
];

const MAX_QUERY_LENGTH = 1024;
const MAX_GROUP_BY = 3;
const MAX_METRICS = 6;
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

export function isNumericSystemField(field: TQueryFieldRef): boolean {
  return field.kind === 'system' && NUMERIC_SYSTEM_FIELDS.has(field.field);
}

export function fieldDisplayKey(field: TQueryFieldRef): string {
  return field.kind === 'system' ? SYSTEM_DISPLAY_KEY[field.field] : `data.${field.key}`;
}

export function resolveQueryField(raw: string, offset: number): TQueryFieldRef {
  if (raw.startsWith('data.') || raw.startsWith('attr.')) {
    const key = raw.slice(5);
    if (!isValidAttrKey(key)) {
      throw new TelemetryQueryError(`Invalid attribute key "${key}"`, offset);
    }
    return { kind: 'attr', key };
  }
  const sys = SYSTEM_ALIASES[raw.toLowerCase()];
  if (sys) return { kind: 'system', field: sys };
  if (isValidAttrKey(raw)) return { kind: 'attr', key: raw };
  throw new TelemetryQueryError(`Invalid field name "${raw}"`, offset);
}

function parseNumericOperand(raw: string, field: TQueryFieldRef, offset: number): number {
  const trimmed = raw.trim();
  const durMatch = /^(-?\d+(?:\.\d+)?)(ms|s)$/i.exec(trimmed);
  if (durMatch) {
    const num = Number(durMatch[1]);
    if (!Number.isFinite(num)) throw new TelemetryQueryError(`Invalid number "${raw}"`, offset);
    return durMatch[2].toLowerCase() === 's' ? num * 1000 : num;
  }
  const num = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(num)) {
    throw new TelemetryQueryError(`Field "${fieldDisplayKey(field)}" requires a numeric value, got "${raw}"`, offset);
  }
  return num;
}

function parseIntervalSeconds(raw: string, offset: number): number {
  const m = /^(\d+)(s|m|h|d)$/i.exec(raw.trim());
  if (!m) {
    throw new TelemetryQueryError(`Invalid time interval "${raw}" (expected e.g. 30s, 5m, 1h, 1d)`, offset);
  }
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const mult = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  const sec = n * mult;
  if (!Number.isFinite(sec) || sec < 10 || sec > 86400) {
    throw new TelemetryQueryError('Time bucket interval must be between 10s and 1d', offset);
  }
  return sec;
}

const MAX_TIME_RANGE_MS = 365 * 86_400_000;

function parseLastRange(raw: string, offset: number): TQueryTimeRange {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'all') return { kind: 'all' };
  const m = /^(\d+)(s|m|h|d)$/.exec(trimmed);
  if (!m) {
    throw new TelemetryQueryError(`Invalid last= range "${raw}" (expected e.g. 30m, 1h, 24h, 7d, 30d, or all)`, offset);
  }
  const n = Number(m[1]);
  const mult = m[2] === 's' ? 1000 : m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : 86_400_000;
  const durationMs = n * mult;
  if (!Number.isFinite(durationMs) || durationMs < 10_000 || durationMs > MAX_TIME_RANGE_MS) {
    throw new TelemetryQueryError('last= range must be between 10s and 365d', offset);
  }
  return { kind: 'relative', durationMs, label: trimmed };
}

function parseTimestampOperand(raw: string, offset: number, nowMs: number): { readonly iso: string; readonly ms: number } {
  const trimmed = raw.trim();
  const rel = /^-(\d+)(s|m|h|d)$/i.exec(trimmed);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    const ms = nowMs - n * mult;
    if (!Number.isFinite(ms)) throw new TelemetryQueryError(`Invalid relative timestamp "${raw}"`, offset);
    return { iso: new Date(ms).toISOString(), ms };
  }
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const candidate = dateOnly ? `${trimmed}T00:00:00.000Z` : trimmed;
  const ms = Date.parse(candidate);
  if (!Number.isFinite(ms)) {
    throw new TelemetryQueryError(`Invalid timestamp "${raw}" (expected ISO date/time or relative offset like -1h, -24h)`, offset);
  }
  return { iso: new Date(ms).toISOString(), ms };
}

// ---- Tokenizer ---------------------------------------------------------------------------------

type TTokenKind = 'word' | 'string' | 'op' | 'lparen' | 'rparen' | 'pipe' | 'comma' | 'minus';

interface IToken {
  readonly kind: TTokenKind;
  readonly value: string;
  readonly offset: number;
  readonly quoted?: boolean;
}

function tokenize(input: string): IToken[] {
  const tokens: IToken[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    const start = i;
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(', offset: start });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')', offset: start });
      i++;
      continue;
    }
    if (ch === '|') {
      tokens.push({ kind: 'pipe', value: '|', offset: start });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', offset: start });
      i++;
      continue;
    }
    if (ch === '!' && input[i + 1] === '=') {
      tokens.push({ kind: 'op', value: '!=', offset: start });
      i += 2;
      continue;
    }
    if (ch === '>' || ch === '<') {
      if (input[i + 1] === '=') {
        tokens.push({ kind: 'op', value: `${ch}=`, offset: start });
        i += 2;
      } else {
        tokens.push({ kind: 'op', value: ch, offset: start });
        i++;
      }
      continue;
    }
    if (ch === '=') {
      if (input[i + 1] === '=') i++;
      tokens.push({ kind: 'op', value: '=', offset: start });
      i++;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i++;
      let out = '';
      let closed = false;
      while (i < len) {
        const c = input[i];
        if (c === '\\' && i + 1 < len) {
          out += input[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        out += c;
        i++;
      }
      if (!closed) {
        throw new TelemetryQueryError('Unterminated quoted string', start);
      }
      tokens.push({ kind: 'string', value: out, offset: start, quoted: true });
      continue;
    }
    // Unary minus only when starting a token before a word, quote, or '(', not inside a negative number operand after an op
    const prev = tokens[tokens.length - 1];
    if (ch === '-' && (!prev || prev.kind !== 'op') && i + 1 < len && input[i + 1] !== ' ' && input[i + 1] !== '\t') {
      tokens.push({ kind: 'minus', value: '-', offset: start });
      i++;
      continue;
    }
    // Unquoted word/value: stops at whitespace or syntax punctuation
    while (i < len) {
      const c = input[i];
      if (
        c === ' ' || c === '\t' || c === '\n' || c === '\r'
        || c === '(' || c === ')' || c === '|' || c === ','
        || c === '=' || c === '>' || c === '<'
        || (c === '!' && input[i + 1] === '=')
      ) {
        break;
      }
      i++;
    }
    const word = input.slice(start, i);
    if (!word) {
      throw new TelemetryQueryError(`Unexpected character "${ch}"`, start);
    }
    tokens.push({ kind: 'word', value: word, offset: start });
  }
  return tokens;
}

// ---- Recursive Descent Parser ------------------------------------------------------------------

class QueryParser {
  private pos = 0;

  private readonly nowMs: number;

  timeRange: TQueryTimeRange | undefined;

  hasTsFilter = false;

  constructor(private readonly tokens: readonly IToken[], nowMs = Date.now()) {
    this.nowMs = nowMs;
  }

  private peek(delta = 0): IToken | undefined {
    return this.tokens[this.pos + delta];
  }

  private consume(): IToken {
    return this.tokens[this.pos++];
  }

  private atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  private isWord(tok: IToken | undefined, expected: string): boolean {
    return tok?.kind === 'word' && tok.value.toLowerCase() === expected;
  }

  parseFilter(): TFilterNode | null {
    if (this.atEnd() || this.peek()?.kind === 'pipe') return null;
    return this.parseOr();
  }

  private parseOr(): TFilterNode | null {
    const first = this.parseAnd();
    const items: TFilterNode[] = first ? [first] : [];
    while (!this.atEnd() && this.peek()?.kind !== 'pipe' && this.peek()?.kind !== 'rparen') {
      if (this.isWord(this.peek(), 'or')) {
        const orTok = this.consume();
        if (this.atEnd() || this.peek()?.kind === 'pipe' || this.peek()?.kind === 'rparen') {
          throw new TelemetryQueryError('Expected expression after OR', orTok.offset);
        }
        const next = this.parseAnd();
        if (next) items.push(next);
      } else {
        break;
      }
    }
    if (items.length === 0) return null;
    return items.length === 1 ? items[0] : { type: 'or', items };
  }

  private parseAnd(): TFilterNode | null {
    const first = this.parseUnary();
    const items: TFilterNode[] = first ? [first] : [];
    while (!this.atEnd() && this.peek()?.kind !== 'pipe' && this.peek()?.kind !== 'rparen') {
      if (this.isWord(this.peek(), 'or')) break;
      if (this.isWord(this.peek(), 'and')) {
        const andTok = this.consume();
        if (this.atEnd() || this.peek()?.kind === 'pipe' || this.peek()?.kind === 'rparen') {
          throw new TelemetryQueryError('Expected expression after AND', andTok.offset);
        }
      }
      const next = this.parseUnary();
      if (next) items.push(next);
    }
    if (items.length === 0) return null;
    return items.length === 1 ? items[0] : { type: 'and', items };
  }

  private parseUnary(): TFilterNode | null {
    const tok = this.peek();
    if (!tok) throw new TelemetryQueryError('Unexpected end of query', 0);
    if (tok.kind === 'minus' || this.isWord(tok, 'not')) {
      this.consume();
      if (this.atEnd() || this.peek()?.kind === 'pipe' || this.peek()?.kind === 'rparen') {
        throw new TelemetryQueryError(`Expected expression after "${tok.value}"`, tok.offset);
      }
      const inner = this.parseUnary();
      if (!inner) {
        throw new TelemetryQueryError(`Cannot negate time range after "${tok.value}"`, tok.offset);
      }
      return { type: 'not', item: inner };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): TFilterNode | null {
    const tok = this.peek();
    if (!tok) throw new TelemetryQueryError('Unexpected end of query', 0);

    if (tok.kind === 'lparen') {
      this.consume();
      if (this.peek()?.kind === 'rparen') {
        throw new TelemetryQueryError('Empty parentheses in query', tok.offset);
      }
      const inner = this.parseOr();
      const close = this.peek();
      if (close?.kind !== 'rparen') {
        throw new TelemetryQueryError('Missing closing ")"', tok.offset);
      }
      this.consume();
      return inner;
    }

    if (tok.kind === 'string') {
      this.consume();
      return { type: 'text', value: tok.value };
    }

    if (tok.kind === 'word') {
      // Shorthand `has:field`
      if (tok.value.toLowerCase().startsWith('has:') && tok.value.length > 4) {
        this.consume();
        const field = resolveQueryField(tok.value.slice(4), tok.offset + 4);
        return { type: 'exists', field };
      }
      // Lookahead for comparison operator: `field = value`, `field != value`, `duration > 200ms`, `last = 24h`, `ts >= -1h`
      const next = this.peek(1);
      if (next?.kind === 'op') {
        const fieldTok = this.consume();
        const opTok = this.consume();
        const valTok = this.peek();
        if (!valTok || (valTok.kind !== 'word' && valTok.kind !== 'string')) {
          throw new TelemetryQueryError(`Expected value after "${fieldTok.value} ${opTok.value}"`, opTok.offset);
        }
        this.consume();
        const op = opTok.value as TCompareOp;

        // Top-level query time window: `last=30m`, `last=1h`, `last=24h`, `last=7d`, `last=30d`, `last=all`
        if (fieldTok.value.toLowerCase() === 'last') {
          if (op !== '=') {
            throw new TelemetryQueryError('Field "last" only supports "=" (e.g. last=1h, last=24h, last=all)', opTok.offset);
          }
          this.timeRange = parseLastRange(valTok.value, valTok.offset);
          return null;
        }

        const field = resolveQueryField(fieldTok.value, fieldTok.offset);
        if (field.kind === 'system' && field.field === 'ts') {
          const parsedTs = parseTimestampOperand(valTok.value, valTok.offset, this.nowMs);
          this.hasTsFilter = true;
          return {
            type: 'compare',
            field,
            op,
            value: valTok.value,
            timestampIso: parsedTs.iso,
            timestampMs: parsedTs.ms,
          };
        }

        if (!valTok.quoted && valTok.value === '*') {
          if (op === '=') return { type: 'exists', field };
          if (op === '!=') return { type: 'not', item: { type: 'exists', field } };
          throw new TelemetryQueryError(`Wildcard "*" cannot be used with "${op}"`, valTok.offset);
        }
        const isRangeOp = op === '>' || op === '>=' || op === '<' || op === '<=';
        if (isRangeOp || isNumericSystemField(field)) {
          const numericValue = parseNumericOperand(valTok.value, field, valTok.offset);
          return { type: 'compare', field, op, value: valTok.value, numericValue };
        }
        return { type: 'compare', field, op, value: valTok.value };
      }

      // Bare text search term
      this.consume();
      return { type: 'text', value: tok.value };
    }

    throw new TelemetryQueryError(`Unexpected token "${tok.value}"`, tok.offset);
  }

  parsePipes(): IAggregateSpec | null {
    if (this.atEnd()) return null;
    const pipeTok = this.peek();
    if (pipeTok?.kind !== 'pipe') {
      throw new TelemetryQueryError(`Unexpected token "${pipeTok?.value ?? ''}"`, pipeTok?.offset ?? 0);
    }

    let metrics: IAggregateMetricSpec[] | null = null;
    let groupBy: TQueryFieldRef[] = [];
    let timeBucketSec: number | undefined;
    let sortBy: { readonly column: string; readonly dir: 'asc' | 'desc' } | undefined;
    let limit = DEFAULT_LIMIT;

    while (!this.atEnd()) {
      const p = this.consume();
      if (p.kind !== 'pipe') {
        throw new TelemetryQueryError(`Expected "|" before "${p.value}"`, p.offset);
      }
      const head = this.peek();
      if (!head || head.kind !== 'word') {
        throw new TelemetryQueryError('Expected command after "|"', p.offset);
      }

      const cmd = head.value.toLowerCase();
      if (cmd === 'sort') {
        this.consume();
        sortBy = this.parseSortArgs(head.offset);
        continue;
      }
      if (cmd === 'limit') {
        this.consume();
        limit = this.parseLimitArgs(head.offset);
        continue;
      }

      if (metrics !== null) {
        throw new TelemetryQueryError('Only one aggregation stage is supported per query', head.offset);
      }
      if (cmd === 'stats') {
        this.consume();
      }
      const parsed = this.parseAggregateStage(head.offset);
      metrics = parsed.metrics;
      groupBy = parsed.groupBy;
      timeBucketSec = parsed.timeBucketSec;
      if (parsed.sortBy) sortBy = parsed.sortBy;
      if (parsed.limit !== undefined) limit = parsed.limit;
    }

    if (!metrics || metrics.length === 0) {
      throw new TelemetryQueryError('Pipe query must include an aggregation (e.g. | count by route)', pipeTok.offset);
    }

    return {
      metrics,
      groupBy,
      ...(timeBucketSec !== undefined ? { timeBucketSec } : {}),
      ...(sortBy ? { sortBy } : {}),
      limit,
    };
  }

  private parseSortArgs(offset: number): { readonly column: string; readonly dir: 'asc' | 'desc' } {
    const colTok = this.peek();
    if (!colTok || colTok.kind !== 'word') {
      throw new TelemetryQueryError('Expected column name after "sort"', offset);
    }
    this.consume();
    let dir: 'asc' | 'desc' = 'desc';
    const dirTok = this.peek();
    if (this.isWord(dirTok, 'asc')) {
      this.consume();
      dir = 'asc';
    } else if (this.isWord(dirTok, 'desc')) {
      this.consume();
      dir = 'desc';
    }
    return { column: colTok.value, dir };
  }

  private parseLimitArgs(offset: number): number {
    const numTok = this.peek();
    if (!numTok || numTok.kind !== 'word' || !/^\d+$/.test(numTok.value)) {
      throw new TelemetryQueryError('Expected positive integer after "limit"', offset);
    }
    this.consume();
    const n = Number(numTok.value);
    if (n < 1 || n > MAX_LIMIT) {
      throw new TelemetryQueryError(`Limit must be between 1 and ${MAX_LIMIT}`, numTok.offset);
    }
    return n;
  }

  private parseAggregateStage(stageOffset: number): {
    metrics: IAggregateMetricSpec[];
    groupBy: TQueryFieldRef[];
    timeBucketSec?: number;
    sortBy?: { readonly column: string; readonly dir: 'asc' | 'desc' };
    limit?: number;
  } {
    const metrics: IAggregateMetricSpec[] = [];
    while (!this.atEnd() && this.peek()?.kind !== 'pipe') {
      if (this.isWord(this.peek(), 'by') || this.isWord(this.peek(), 'sort') || this.isWord(this.peek(), 'limit')) {
        break;
      }
      if (metrics.length > 0) {
        if (this.peek()?.kind === 'comma') this.consume();
        else break;
      }
      if (metrics.length >= MAX_METRICS) {
        throw new TelemetryQueryError(`At most ${MAX_METRICS} metrics are allowed per query`, this.peek()?.offset ?? stageOffset);
      }
      metrics.push(this.parseMetric());
    }

    if (metrics.length === 0) {
      throw new TelemetryQueryError('Expected metric (count, traces, visitors, errors, p50, p95, avg, min, max, sum)', stageOffset);
    }

    const groupBy: TQueryFieldRef[] = [];
    let timeBucketSec: number | undefined;
    if (this.isWord(this.peek(), 'by')) {
      const byTok = this.consume();
      let count = 0;
      while (!this.atEnd() && this.peek()?.kind !== 'pipe') {
        if (this.isWord(this.peek(), 'sort') || this.isWord(this.peek(), 'limit')) break;
        if (count > 0) {
          if (this.peek()?.kind === 'comma') this.consume();
          else break;
        }
        const tok = this.peek();
        if (!tok || tok.kind !== 'word') {
          throw new TelemetryQueryError('Expected field or time(...) after "by"', byTok.offset);
        }
        if (tok.value.toLowerCase() === 'time' && this.peek(1)?.kind === 'lparen') {
          this.consume(); // time
          this.consume(); // (
          const intervalTok = this.peek();
          if (!intervalTok || intervalTok.kind !== 'word') {
            throw new TelemetryQueryError('Expected interval inside time(...), e.g. time(5m)', tok.offset);
          }
          this.consume();
          if (this.peek()?.kind !== 'rparen') {
            throw new TelemetryQueryError('Missing ")" after time interval', tok.offset);
          }
          this.consume();
          timeBucketSec = parseIntervalSeconds(intervalTok.value, intervalTok.offset);
        } else {
          if (groupBy.length >= MAX_GROUP_BY) {
            throw new TelemetryQueryError(`At most ${MAX_GROUP_BY} group-by fields are allowed`, tok.offset);
          }
          this.consume();
          groupBy.push(resolveQueryField(tok.value, tok.offset));
        }
        count++;
      }
      if (count === 0) {
        throw new TelemetryQueryError('Expected field or time(...) after "by"', byTok.offset);
      }
    }

    let sortBy: { readonly column: string; readonly dir: 'asc' | 'desc' } | undefined;
    let limit: number | undefined;
    while (!this.atEnd() && this.peek()?.kind !== 'pipe') {
      if (this.isWord(this.peek(), 'sort')) {
        const t = this.consume();
        sortBy = this.parseSortArgs(t.offset);
      } else if (this.isWord(this.peek(), 'limit')) {
        const t = this.consume();
        limit = this.parseLimitArgs(t.offset);
      } else {
        const bad = this.peek()!;
        throw new TelemetryQueryError(`Unexpected token "${bad.value}" in aggregation stage`, bad.offset);
      }
    }

    return { metrics, groupBy, timeBucketSec, sortBy, limit };
  }

  private parseMetric(): IAggregateMetricSpec {
    const tok = this.peek();
    if (!tok || tok.kind !== 'word') {
      throw new TelemetryQueryError('Expected metric name', tok?.offset ?? 0);
    }
    const fnRaw = tok.value.toLowerCase();
    const zeroArgFns: Record<string, TAggregateFn> = {
      count: 'count',
      traces: 'traces',
      visitors: 'visitors',
      errors: 'errors',
    };
    const fieldFns: Record<string, TAggregateFn> = {
      p50: 'p50',
      p95: 'p95',
      avg: 'avg',
      min: 'min',
      max: 'max',
      sum: 'sum',
    };

    if (fnRaw in zeroArgFns) {
      this.consume();
      // Allow optional empty parens: count()
      if (this.peek()?.kind === 'lparen' && this.peek(1)?.kind === 'rparen') {
        this.consume();
        this.consume();
      }
      const fn = zeroArgFns[fnRaw];
      return { fn, alias: fn, label: fn, unit: 'count' };
    }

    if (fnRaw in fieldFns) {
      this.consume();
      if (this.peek()?.kind !== 'lparen') {
        throw new TelemetryQueryError(`Metric "${fnRaw}" requires a field, e.g. ${fnRaw}(duration)`, tok.offset);
      }
      this.consume(); // (
      const fieldTok = this.peek();
      if (!fieldTok || fieldTok.kind !== 'word') {
        throw new TelemetryQueryError(`Expected numeric field inside ${fnRaw}(...)`, tok.offset);
      }
      this.consume();
      if (this.peek()?.kind !== 'rparen') {
        throw new TelemetryQueryError(`Missing ")" after ${fnRaw}(${fieldTok.value}`, tok.offset);
      }
      this.consume(); // )
      const field = resolveQueryField(fieldTok.value, fieldTok.offset);
      if (field.kind === 'system' && !NUMERIC_SYSTEM_FIELDS.has(field.field)) {
        throw new TelemetryQueryError(`Metric "${fnRaw}" requires a numeric field (duration, status, or data.<key>)`, fieldTok.offset);
      }
      const fn = fieldFns[fnRaw];
      const disp = fieldDisplayKey(field);
      const safeSuffix = disp.replace(/[^a-zA-Z0-9_]/g, '_');
      return {
        fn,
        field,
        alias: `${fn}_${safeSuffix}`,
        label: `${fn}(${disp})`,
        unit: field.kind === 'system' && field.field === 'durationMs' ? 'ms' : 'count',
      };
    }

    throw new TelemetryQueryError(`Unknown metric "${tok.value}" (expected count, traces, visitors, errors, p50, p95, avg, min, max, sum)`, tok.offset);
  }
}

/** Parse a one-line telemetry query (filter + optional time range + optional | aggregation pipes). */
export function parseTelemetryQuery(input: string, options: { readonly nowMs?: number } = {}): TTelemetryQueryParseResult {
  const raw = input.trim();
  if (raw.length > MAX_QUERY_LENGTH) {
    return { ok: false, error: `Query exceeds maximum length of ${MAX_QUERY_LENGTH} characters`, offset: MAX_QUERY_LENGTH };
  }
  if (!raw) {
    return { ok: true, query: { raw: '', filter: null, aggregate: null } };
  }
  try {
    const tokens = tokenize(raw);
    const parser = new QueryParser(tokens, options.nowMs ?? Date.now());
    const filter = parser.parseFilter();
    const aggregate = parser.parsePipes();
    return {
      ok: true,
      query: {
        raw,
        filter,
        aggregate,
        ...(parser.timeRange ? { timeRange: parser.timeRange } : {}),
        ...(parser.hasTsFilter ? { hasTsFilter: true } : {}),
      },
    };
  } catch (err) {
    if (err instanceof TelemetryQueryError) {
      return { ok: false, error: err.message, offset: err.offset };
    }
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid query', offset: 0 };
  }
}

/**
 * Resolve effective ISO `from` / `to` time bounds from a parsed query's `last=...` / `ts` clauses
 * combined with optional external `from` / `to` defaults.
 */
export function resolveQueryTimeBounds(
  parsed: IParsedTelemetryQuery | null,
  fallback: { readonly from?: string; readonly to?: string; readonly nowMs?: number } = {},
): { readonly from?: string; readonly to?: string } {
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

/** Extract only the filter portion before any unquoted "|". */
export function extractFilterPart(input: string): string {
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
    } else if (ch === '|') {
      return input.slice(0, i).trim();
    }
  }
  return input.trim();
}

/**
 * Detect whether a query string declares an explicit time window (`last=<val>` or `ts<op>...`).
 * Returns the `last=` value (e.g. `'30m'`, `'1h'`, `'24h'`, `'7d'`, `'30d'`, `'all'`), `'custom'` for `ts` bounds, or `null`.
 */
export function extractQueryTimeRange(input: string): string | null {
  const filterPart = extractFilterPart(input);
  if (!filterPart) return null;
  const lastMatch = /(?:^|\s)last\s*=\s*([a-zA-Z0-9]+)(?=\s|$)/i.exec(filterPart);
  if (lastMatch) return lastMatch[1].toLowerCase();
  if (/(?:^|\s)(?:ts|time)\s*(?:>=|<=|>|<|=|!=)\s*\S+/i.test(filterPart)) return 'custom';
  return null;
}

/**
 * Set or replace `last=<value>` in a telemetry query string while preserving all other filters and `| pipes`.
 */
export function setQueryTimeRange(current: string, range: string): string {
  const trimmed = current.trim();
  const filterPart = extractFilterPart(trimmed);
  const pipePart = trimmed.slice(filterPart.length).trim();
  const cleanedFilter = filterPart
    .replace(/(?:^|\s)last\s*=\s*\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const token = `last=${range.trim()}`;
  const nextFilter = cleanedFilter ? `${token} ${cleanedFilter}` : token;
  return pipePart ? `${nextFilter} ${pipePart}` : nextFilter;
}

function compactIsoUtc(iso: string): string {
  return iso.replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Replace any `last=...` or `ts<op>...` clauses with an explicit pinned UTC time window
 * (`ts>=... ts<=...`) while preserving all other filters and `| pipes`.
 */
export function pinQueryTimeRange(current: string, fromIso: string, toIso: string): string {
  const trimmed = current.trim();
  const filterPart = extractFilterPart(trimmed);
  const pipePart = trimmed.slice(filterPart.length).trim();
  const cleanedFilter = filterPart
    .replace(/(?:^|\s)last\s*=\s*\S+/gi, ' ')
    .replace(/(?:^|\s)(?:ts|time)\s*(?:>=|<=|>|<|=|!=)\s*(?:"[^"]*"|'[^']*'|\S+)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const pinned = `ts>=${compactIsoUtc(fromIso)} ts<=${compactIsoUtc(toIso)}`;
  const nextFilter = cleanedFilter ? `${pinned} ${cleanedFilter}` : pinned;
  return pipePart ? `${nextFilter} ${pipePart}` : nextFilter;
}

export interface IQueryTimeWindowInfo {
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly isPinned: boolean;
  readonly isAll: boolean;
}

function collectTsBounds(
  node: TFilterNode | null,
  acc: { fromMs?: number; toMs?: number; hasRelativeTs: boolean; hasAbsoluteTs: boolean },
): void {
  if (!node) return;
  if (node.type === 'and' || node.type === 'or') {
    for (const item of node.items) collectTsBounds(item, acc);
    return;
  }
  if (node.type === 'not') {
    collectTsBounds(node.item, acc);
    return;
  }
  if (node.type === 'compare' && node.field.kind === 'system' && node.field.field === 'ts' && node.timestampMs !== undefined) {
    if (/^-\d+(?:s|m|h|d)$/i.test(node.value.trim())) acc.hasRelativeTs = true;
    else acc.hasAbsoluteTs = true;
    if (node.op === '>' || node.op === '>=') {
      acc.fromMs = acc.fromMs === undefined ? node.timestampMs : Math.max(acc.fromMs, node.timestampMs);
    } else if (node.op === '<' || node.op === '<=') {
      acc.toMs = acc.toMs === undefined ? node.timestampMs : Math.min(acc.toMs, node.timestampMs);
    }
  }
}

/** Describe the concrete [fromMs, toMs] window a query executes against at `executedAtMs`. */
export function describeQueryTimeWindow(
  input: string,
  executedAtMs = Date.now(),
  defaultDurationMs = 60 * 60_000,
): IQueryTimeWindowInfo {
  const parsed = parseTelemetryQuery(extractFilterPart(input), { nowMs: executedAtMs });
  if (!parsed.ok) {
    return { fromMs: executedAtMs - defaultDurationMs, toMs: executedAtMs, isPinned: false, isAll: false };
  }
  if (parsed.query.timeRange?.kind === 'all') {
    return { isPinned: false, isAll: true };
  }
  if (parsed.query.timeRange?.kind === 'relative') {
    return {
      fromMs: executedAtMs - parsed.query.timeRange.durationMs,
      toMs: executedAtMs,
      isPinned: false,
      isAll: false,
    };
  }
  if (parsed.query.hasTsFilter) {
    const acc: { fromMs?: number; toMs?: number; hasRelativeTs: boolean; hasAbsoluteTs: boolean } = {
      hasRelativeTs: false,
      hasAbsoluteTs: false,
    };
    collectTsBounds(parsed.query.filter, acc);
    return {
      fromMs: acc.fromMs,
      toMs: acc.toMs ?? executedAtMs,
      isPinned: acc.hasAbsoluteTs && !acc.hasRelativeTs && acc.fromMs !== undefined && acc.toMs !== undefined,
      isAll: false,
    };
  }
  return {
    fromMs: executedAtMs - defaultDurationMs,
    toMs: executedAtMs,
    isPinned: false,
    isAll: false,
  };
}

/** Quote a value if it contains whitespace or query syntax characters. */
export function formatQueryValue(value: string): string {
  if (!value) return '""';
  if (/[\s()|,=><"'!]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

/** Append a filter term before any active "|" pipe without duplicating an existing identical term. */
export function appendQueryFilter(current: string, field: string, value: string): string {
  const term = `${field}=${formatQueryValue(value)}`;
  let pipeIdx = -1;
  let quote: string | null = null;
  for (let i = 0; i < current.length; i++) {
    const ch = current[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === '\'') quote = ch;
    else if (ch === '|') {
      pipeIdx = i;
      break;
    }
  }
  const filterPart = (pipeIdx >= 0 ? current.slice(0, pipeIdx) : current).trim();
  const pipePart = pipeIdx >= 0 ? current.slice(pipeIdx).trim() : '';
  if (filterPart.split(/\s+/).includes(term)) return current.trim();
  const nextFilter = filterPart ? `${filterPart} ${term}` : term;
  return pipePart ? `${nextFilter} ${pipePart}` : nextFilter;
}

// ---- JS Evaluator & Aggregator (MemoryTelemetryStore & Live Tail) ------------------------------

function readEventFieldString(ev: ITelemetryEvent, field: TQueryFieldRef): string | null {
  if (field.kind === 'system') {
    const val = ev[field.field];
    if (val === undefined || val === null) return null;
    return String(val);
  }
  const val = ev.attrs[field.key];
  if (val === undefined || val === null) return null;
  return String(val);
}

function readEventFieldNumber(ev: ITelemetryEvent, field: TQueryFieldRef): number | null {
  if (field.kind === 'system') {
    const val = ev[field.field];
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  }
  const val = ev.attrs[field.key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function wildcardMatches(haystack: string, pattern: string): boolean {
  if (!pattern.includes('*')) return haystack === pattern;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(haystack);
}

/** Evaluate a parsed filter AST against a single telemetry event. */
export function evaluateFilter(node: TFilterNode | null, ev: ITelemetryEvent): boolean {
  if (!node) return true;
  if (node.type === 'and') return node.items.every((item) => evaluateFilter(item, ev));
  if (node.type === 'or') return node.items.some((item) => evaluateFilter(item, ev));
  if (node.type === 'not') return !evaluateFilter(node.item, ev);
  if (node.type === 'exists') {
    const s = readEventFieldString(ev, node.field);
    return s !== null && s !== '';
  }
  if (node.type === 'text') {
    const needle = node.value.toLowerCase();
    const hay = `${ev.name} ${ev.message} ${ev.path} ${ev.route} ${ev.tileName} ${JSON.stringify(ev.attrs)}`.toLowerCase();
    return hay.includes(needle);
  }
  // compare
  if (node.timestampMs !== undefined && node.field.kind === 'system' && node.field.field === 'ts') {
    const actual = Date.parse(ev.ts);
    if (!Number.isFinite(actual)) return node.op === '!=';
    if (node.op === '=') return actual === node.timestampMs;
    if (node.op === '!=') return actual !== node.timestampMs;
    if (node.op === '>') return actual > node.timestampMs;
    if (node.op === '>=') return actual >= node.timestampMs;
    if (node.op === '<') return actual < node.timestampMs;
    return actual <= node.timestampMs;
  }
  if (node.numericValue !== undefined && (node.op === '>' || node.op === '>=' || node.op === '<' || node.op === '<=' || isNumericSystemField(node.field))) {
    const actual = readEventFieldNumber(ev, node.field);
    if (actual === null) return node.op === '!=';
    if (node.op === '=') return actual === node.numericValue;
    if (node.op === '!=') return actual !== node.numericValue;
    if (node.op === '>') return actual > node.numericValue;
    if (node.op === '>=') return actual >= node.numericValue;
    if (node.op === '<') return actual < node.numericValue;
    return actual <= node.numericValue;
  }
  const actual = readEventFieldString(ev, node.field);
  if (actual === null) return node.op === '!=';
  const matched = wildcardMatches(actual, node.value);
  return node.op === '!=' ? !matched : matched;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return Math.round(sorted[idx] * 100) / 100;
}

function bucketIso(tsIso: string, bucketSec: number): string {
  const ms = Date.parse(tsIso);
  if (!Number.isFinite(ms)) return tsIso;
  const stepMs = bucketSec * 1000;
  const snapped = Math.floor(ms / stepMs) * stepMs;
  return new Date(snapped).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Run filter + aggregation pipeline in memory (used by MemoryTelemetryStore / mosetta dev). */
export function aggregateEvents(events: readonly ITelemetryEvent[], parsed: IParsedTelemetryQuery): IAggregateResult {
  const matched = parsed.filter ? events.filter((ev) => evaluateFilter(parsed.filter, ev)) : events;
  const agg: IAggregateSpec = parsed.aggregate ?? {
    metrics: [{ fn: 'count', alias: 'count', label: 'count', unit: 'count' }],
    groupBy: [],
    limit: DEFAULT_LIMIT,
  };

  interface IGroupAcc {
    readonly keys: Record<string, string>;
    count: number;
    errors: number;
    readonly traces: Set<string>;
    readonly visitors: Set<string>;
    readonly numericValues: Map<string, number[]>;
  }

  const groups = new Map<string, IGroupAcc>();
  const ensureGroup = (keyStr: string, keys: Record<string, string>): IGroupAcc => {
    let acc = groups.get(keyStr);
    if (!acc) {
      acc = {
        keys,
        count: 0,
        errors: 0,
        traces: new Set(),
        visitors: new Set(),
        numericValues: new Map(),
      };
      groups.set(keyStr, acc);
    }
    return acc;
  };

  for (const ev of matched) {
    const keys: Record<string, string> = {};
    const parts: string[] = [];
    if (agg.timeBucketSec !== undefined) {
      const b = bucketIso(ev.ts, agg.timeBucketSec);
      keys._bucket = b;
      parts.push(b);
    }
    for (const g of agg.groupBy) {
      const colKey = fieldDisplayKey(g);
      const val = readEventFieldString(ev, g) ?? '';
      keys[colKey] = val;
      parts.push(val);
    }
    const acc = ensureGroup(parts.join('\u0000'), keys);
    acc.count++;
    if (ev.kind === 'error' || ev.level === 'error' || ev.statusCode >= 500) acc.errors++;
    if (ev.traceId) acc.traces.add(ev.traceId);
    if (ev.visitorHash) acc.visitors.add(ev.visitorHash);

    for (const m of agg.metrics) {
      if (!m.field) continue;
      const num = readEventFieldNumber(ev, m.field);
      if (num === null) continue;
      let list = acc.numericValues.get(m.alias);
      if (!list) {
        list = [];
        acc.numericValues.set(m.alias, list);
      }
      list.push(num);
    }
  }

  // Scalar query with 0 matched events still returns a single zeroed row
  if (groups.size === 0 && agg.groupBy.length === 0 && agg.timeBucketSec === undefined) {
    ensureGroup('', {});
  }

  const columns: IAggregateColumn[] = [];
  if (agg.timeBucketSec !== undefined) {
    columns.push({ key: '_bucket', label: 'Time', role: 'time' });
  }
  for (const g of agg.groupBy) {
    const k = fieldDisplayKey(g);
    columns.push({ key: k, label: k, role: 'group' });
  }
  for (const m of agg.metrics) {
    columns.push({ key: m.alias, label: m.label, role: 'metric', unit: m.unit });
  }

  const rows: Array<Record<string, string | number>> = [];
  for (const acc of groups.values()) {
    const row: Record<string, string | number> = { ...acc.keys };
    for (const m of agg.metrics) {
      if (m.fn === 'count') {
        row[m.alias] = acc.count;
      } else if (m.fn === 'traces') {
        row[m.alias] = acc.traces.size;
      } else if (m.fn === 'visitors') {
        row[m.alias] = acc.visitors.size;
      } else if (m.fn === 'errors') {
        row[m.alias] = acc.errors;
      } else {
        const nums = [...(acc.numericValues.get(m.alias) ?? [])].sort((a, b) => a - b);
        if (nums.length === 0) {
          row[m.alias] = 0;
        } else if (m.fn === 'p50') {
          row[m.alias] = quantile(nums, 0.5);
        } else if (m.fn === 'p95') {
          row[m.alias] = quantile(nums, 0.95);
        } else if (m.fn === 'min') {
          row[m.alias] = nums[0];
        } else if (m.fn === 'max') {
          row[m.alias] = nums[nums.length - 1];
        } else if (m.fn === 'sum') {
          row[m.alias] = Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
        } else {
          row[m.alias] = Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100;
        }
      }
    }
    rows.push(row);
  }

  const defaultSortCol = agg.timeBucketSec !== undefined ? '_bucket' : agg.metrics[0].alias;
  const defaultSortDir: 'asc' | 'desc' = agg.timeBucketSec !== undefined ? 'asc' : 'desc';
  const sortCol = agg.sortBy?.column ?? defaultSortCol;
  const sortDir = agg.sortBy?.dir ?? defaultSortDir;

  rows.sort((a, b) => {
    const av = a[sortCol];
    const bv = b[sortCol];
    let cmp = 0;
    if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
    else cmp = String(av ?? '').localeCompare(String(bv ?? ''));
    return sortDir === 'asc' ? cmp : -cmp;
  });

  const kind: IAggregateResult['kind'] = agg.timeBucketSec !== undefined
    ? 'timeseries'
    : agg.groupBy.length > 0
      ? 'table'
      : 'scalar';

  return {
    kind,
    columns,
    rows: rows.slice(0, agg.limit),
    totalEvents: matched.length,
    query: parsed.raw,
  };
}

// ---- ClickHouse Parameterized SQL Compiler -----------------------------------------------------

export interface IClickHouseSqlFragment {
  readonly sql: string;
  readonly params: Record<string, string>;
}

function escapeLikeLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function clickhouseFieldExpr(
  field: TQueryFieldRef,
  nextParam: (val: string) => string,
): string {
  if (field.kind === 'system') return SYSTEM_CLICKHOUSE_COL[field.field];
  const k = nextParam(field.key);
  return `attrs_str[{${k}:String}]`;
}

function clickhouseNumericExpr(
  field: TQueryFieldRef,
  nextParam: (val: string) => string,
): string {
  if (field.kind === 'system') return SYSTEM_CLICKHOUSE_COL[field.field];
  const k = nextParam(field.key);
  return `if(mapContains(attrs_num, {${k}:String}), attrs_num[{${k}:String}], toFloat64OrNull(attrs_str[{${k}:String}]))`;
}

/** Compile a parsed filter AST into a 100% parameterized ClickHouse boolean SQL expression. */
export function compileFilterToClickHouse(
  node: TFilterNode | null,
  paramPrefix = 'q',
): IClickHouseSqlFragment {
  if (!node) return { sql: '', params: {} };
  const params: Record<string, string> = {};
  let seq = 0;
  const nextParam = (val: string): string => {
    const name = `${paramPrefix}_${seq++}`;
    params[name] = val;
    return name;
  };

  const emit = (n: TFilterNode): string => {
    if (n.type === 'and') {
      return `(${n.items.map(emit).join(' AND ')})`;
    }
    if (n.type === 'or') {
      return `(${n.items.map(emit).join(' OR ')})`;
    }
    if (n.type === 'not') {
      return `(NOT (${emit(n.item)}))`;
    }
    if (n.type === 'exists') {
      if (n.field.kind === 'attr') {
        const k = nextParam(n.field.key);
        return `((mapContains(attrs_str, {${k}:String}) AND attrs_str[{${k}:String}] != '') OR mapContains(attrs_num, {${k}:String}))`;
      }
      const col = SYSTEM_CLICKHOUSE_COL[n.field.field];
      return NUMERIC_SYSTEM_FIELDS.has(n.field.field) ? `${col} != 0` : `${col} != ''`;
    }
    if (n.type === 'text') {
      const p = nextParam(n.value);
      return `(positionCaseInsensitiveUTF8(message, {${p}:String}) > 0 OR positionCaseInsensitiveUTF8(path, {${p}:String}) > 0 OR positionCaseInsensitiveUTF8(route, {${p}:String}) > 0 OR positionCaseInsensitiveUTF8(name, {${p}:String}) > 0 OR arrayExists(v -> positionCaseInsensitiveUTF8(v, {${p}:String}) > 0, mapValues(attrs_str)))`;
    }

    // compare
    if (n.timestampIso !== undefined && n.field.kind === 'system' && n.field.field === 'ts') {
      const p = nextParam(n.timestampIso);
      return `ts ${n.op} parseDateTime64BestEffort({${p}:String}, 3, 'UTC')`;
    }
    if (n.numericValue !== undefined && (n.op === '>' || n.op === '>=' || n.op === '<' || n.op === '<=' || isNumericSystemField(n.field))) {
      const expr = clickhouseNumericExpr(n.field, nextParam);
      const p = nextParam(String(n.numericValue));
      return `${expr} ${n.op} {${p}:Float64}`;
    }

    const expr = clickhouseFieldExpr(n.field, nextParam);
    const val = n.value;
    if (!val.includes('*')) {
      const p = nextParam(val);
      if (n.field.kind === 'attr' && val.trim() !== '' && Number.isFinite(Number(val))) {
        const k = nextParam(n.field.key);
        const pn = nextParam(String(Number(val)));
        const eq = `(${expr} = {${p}:String} OR (mapContains(attrs_num, {${k}:String}) AND attrs_num[{${k}:String}] = {${pn}:Float64}))`;
        return n.op === '!=' ? `(NOT ${eq})` : eq;
      }
      return n.op === '!=' ? `${expr} != {${p}:String}` : `${expr} = {${p}:String}`;
    }

    // Wildcard patterns: optimize prefix, suffix, contains, and general glob
    let matchSql: string;
    const strippedLead = val.startsWith('*');
    const strippedTrail = val.endsWith('*');
    const inner = val.slice(strippedLead ? 1 : 0, strippedTrail ? val.length - 1 : val.length);
    if (!inner.includes('*')) {
      if (!strippedLead && strippedTrail) {
        const p = nextParam(inner.toLowerCase());
        matchSql = `startsWith(lowerUTF8(${expr}), {${p}:String})`;
      } else if (strippedLead && !strippedTrail) {
        const p = nextParam(inner.toLowerCase());
        matchSql = `endsWith(lowerUTF8(${expr}), {${p}:String})`;
      } else {
        const p = nextParam(inner);
        matchSql = `positionCaseInsensitiveUTF8(${expr}, {${p}:String}) > 0`;
      }
    } else {
      const likePattern = val.split('*').map(escapeLikeLiteral).join('%');
      const p = nextParam(likePattern);
      matchSql = `ilike(${expr}, {${p}:String})`;
    }
    return n.op === '!=' ? `(NOT (${matchSql}))` : matchSql;
  };

  return { sql: emit(node), params };
}

export interface IClickHouseAggregatePlan {
  readonly sql: string;
  readonly countSql: string;
  readonly params: Record<string, string>;
  readonly kind: IAggregateResult['kind'];
  readonly columns: readonly IAggregateColumn[];
  readonly sqlAliasToColumnKey: ReadonlyMap<string, string>;
}

/** Compile a parsed aggregate query into a parameterized ClickHouse SELECT ... GROUP BY plan. */
export function compileAggregateToClickHouse(
  parsed: IParsedTelemetryQuery,
  baseWhereSql: string,
  baseParams: Record<string, string>,
): IClickHouseAggregatePlan {
  const agg: IAggregateSpec = parsed.aggregate ?? {
    metrics: [{ fn: 'count', alias: 'count', label: 'count', unit: 'count' }],
    groupBy: [],
    limit: DEFAULT_LIMIT,
  };

  const params: Record<string, string> = { ...baseParams };
  let seq = 0;
  const nextParam = (val: string): string => {
    const name = `ag_${seq++}`;
    params[name] = val;
    return name;
  };

  const selectCols: string[] = [];
  const groupAliases: string[] = [];
  const columns: IAggregateColumn[] = [];
  const sqlAliasToColumnKey = new Map<string, string>();
  const columnKeyToSqlAlias = new Map<string, string>();

  if (agg.timeBucketSec !== undefined) {
    const sec = Math.max(10, Math.min(86400, Math.floor(agg.timeBucketSec)));
    selectCols.push(`formatDateTime(toStartOfInterval(ts, INTERVAL ${sec} SECOND), '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS _bucket`);
    groupAliases.push('_bucket');
    columns.push({ key: '_bucket', label: 'Time', role: 'time' });
    sqlAliasToColumnKey.set('_bucket', '_bucket');
    columnKeyToSqlAlias.set('_bucket', '_bucket');
  }

  agg.groupBy.forEach((g, idx) => {
    const sqlAlias = `_g${idx}`;
    const colKey = fieldDisplayKey(g);
    const expr = clickhouseFieldExpr(g, nextParam);
    selectCols.push(`${expr} AS ${sqlAlias}`);
    groupAliases.push(sqlAlias);
    columns.push({ key: colKey, label: colKey, role: 'group' });
    sqlAliasToColumnKey.set(sqlAlias, colKey);
    columnKeyToSqlAlias.set(colKey, sqlAlias);
  });

  agg.metrics.forEach((m, idx) => {
    const sqlAlias = `_m${idx}`;
    let expr: string;
    if (m.fn === 'count') {
      expr = 'count()';
    } else if (m.fn === 'traces') {
      expr = 'uniqExact(trace_id)';
    } else if (m.fn === 'visitors') {
      expr = 'uniqExact(visitor_hash)';
    } else if (m.fn === 'errors') {
      expr = 'countIf(kind = \'error\' OR level = \'error\' OR status_code >= 500)';
    } else {
      const numExpr = clickhouseNumericExpr(m.field!, nextParam);
      if (m.fn === 'p50') expr = `round(quantileTDigest(0.5)(${numExpr}), 2)`;
      else if (m.fn === 'p95') expr = `round(quantileTDigest(0.95)(${numExpr}), 2)`;
      else if (m.fn === 'avg') expr = `round(avg(${numExpr}), 2)`;
      else if (m.fn === 'min') expr = `min(${numExpr})`;
      else if (m.fn === 'max') expr = `max(${numExpr})`;
      else expr = `round(sum(${numExpr}), 2)`;
    }
    selectCols.push(`${expr} AS ${sqlAlias}`);
    columns.push({ key: m.alias, label: m.label, role: 'metric', unit: m.unit });
    sqlAliasToColumnKey.set(sqlAlias, m.alias);
    columnKeyToSqlAlias.set(m.alias, sqlAlias);
    columnKeyToSqlAlias.set(m.label, sqlAlias);
  });

  const defaultSortAlias = agg.timeBucketSec !== undefined ? '_bucket' : '_m0';
  const defaultSortDir = agg.timeBucketSec !== undefined ? 'ASC' : 'DESC';
  const requestedAlias = agg.sortBy ? columnKeyToSqlAlias.get(agg.sortBy.column) : undefined;
  const orderAlias = requestedAlias ?? defaultSortAlias;
  const orderDir = agg.sortBy ? (agg.sortBy.dir === 'asc' ? 'ASC' : 'DESC') : defaultSortDir;

  const groupClause = groupAliases.length > 0 ? `GROUP BY ${groupAliases.join(', ')}` : '';
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(agg.limit)));
  const sql = `SELECT ${selectCols.join(', ')} FROM telemetry_events ${baseWhereSql} ${groupClause} ORDER BY ${orderAlias} ${orderDir} LIMIT ${limit}`;
  const countSql = `SELECT count() AS c FROM telemetry_events ${baseWhereSql}`;

  const kind: IAggregateResult['kind'] = agg.timeBucketSec !== undefined
    ? 'timeseries'
    : agg.groupBy.length > 0
      ? 'table'
      : 'scalar';

  return {
    sql,
    countSql,
    params,
    kind,
    columns,
    sqlAliasToColumnKey,
  };
}
