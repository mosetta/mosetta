import { AppError, Errors } from '@mosetta/core';
import { TelemetryQueryError } from './errors';
import { TelemetryQueryLexer } from './queryLexer';
import type { IQueryTokenCursor } from './queryPipeParser';
import { TelemetryQueryPipeParser } from './queryPipeParser';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import { QUERY_MAX_LENGTH, TelemetryQueryFields } from './queryTypes';
import type {
  IAggregateSpec,
  IQueryFunnelSpec,
  IQueryToken,
  TCompareOp,
  TFilterNode,
  TQueryTimeRange,
  TTelemetryQueryParseResult,
} from './queryTypes';

export interface IParseTelemetryQueryOptions {
  readonly nowMs?: number;
}

/** Recursive-descent parser for one-line telemetry queries (filters, time bounds, and `|` pipes). */
export class TelemetryQueryParser implements IQueryTokenCursor {
  private readonly tokens: readonly IQueryToken[];

  private readonly nowMs: number;

  private readonly raw: string;

  private pos = 0;

  private inFilterArgument = false;

  timeRange: TQueryTimeRange | undefined;

  hasTsFilter = false;

  funnel: IQueryFunnelSpec | undefined;

  eventLimit: number | undefined;

  constructor(tokens: readonly IQueryToken[], nowMs = Date.now(), raw = '') {
    this.tokens = tokens;
    this.nowMs = nowMs;
    this.raw = raw;
  }

  static parse(input: string, options: IParseTelemetryQueryOptions = {}): TTelemetryQueryParseResult {
    const raw = input.trim();
    if (raw.length > QUERY_MAX_LENGTH) {
      return {
        ok: false,
        error: `Query exceeds maximum length of ${QUERY_MAX_LENGTH} characters`,
        offset: QUERY_MAX_LENGTH,
      };
    }
    if (!raw) {
      return { ok: true, query: { raw: '', filter: null, aggregate: null } };
    }
    try {
      const tokens = TelemetryQueryLexer.tokenize(raw);
      const parser = new TelemetryQueryParser(tokens, options.nowMs ?? Date.now(), raw);
      const filter = parser.parseFilter();
      const aggregate = parser.parsePipes();
      return {
        ok: true,
        query: {
          raw,
          filter,
          aggregate,
          ...(parser.funnel ? { funnel: parser.funnel } : {}),
          ...(parser.eventLimit !== undefined ? { eventLimit: parser.eventLimit } : {}),
          ...(parser.timeRange ? { timeRange: parser.timeRange } : {}),
          ...(parser.hasTsFilter ? { hasTsFilter: true } : {}),
        },
      };
    } catch (err) {
      if (AppError.isAppError<TelemetryQueryError>(err, 'INVALID_QUERY')) {
        return { ok: false, error: err.message, offset: err.offset };
      }
      return { ok: false, error: Errors.toError(err).message || 'Invalid query', offset: 0 };
    }
  }

  peek(delta = 0): IQueryToken | undefined {
    return this.tokens[this.pos + delta];
  }

  consume(): IQueryToken {
    return this.tokens[this.pos++];
  }

  atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  isWord(tok: IQueryToken | undefined, expected: string): boolean {
    return tok?.kind === 'word' && tok.value.toLowerCase() === expected;
  }

  parseFilter(): TFilterNode | null {
    if (this.atEnd() || this.peek()?.kind === 'pipe') return null;
    return this.parseOr();
  }

  parsePipes(): IAggregateSpec | null {
    const parser = new TelemetryQueryPipeParser(this);
    const aggregate = parser.parsePipes();
    this.funnel = parser.funnel;
    this.eventLimit = parser.eventLimit;
    return aggregate;
  }

  parseFilterArgument(): TFilterNode | null {
    this.inFilterArgument = true;
    try {
      return this.parseFilter();
    } finally {
      this.inFilterArgument = false;
    }
  }

  sourceText(from: number, to: number): string {
    return this.raw.slice(from, to);
  }

  private atFilterBoundary(): boolean {
    const kind = this.peek()?.kind;
    return this.atEnd() || kind === 'pipe' || kind === 'rparen';
  }

  private parseOr(): TFilterNode | null {
    const first = this.parseAnd();
    const items: TFilterNode[] = first ? [first] : [];
    while (!this.atFilterBoundary() && this.isWord(this.peek(), 'or')) {
      const orTok = this.consume();
      if (this.atFilterBoundary()) {
        throw new TelemetryQueryError('Expected expression after OR', orTok.offset);
      }
      const next = this.parseAnd();
      if (next) items.push(next);
    }
    if (items.length === 0) return null;
    return items.length === 1 ? items[0] : { type: 'or', items };
  }

  private parseAnd(): TFilterNode | null {
    const first = this.parseUnary();
    const items: TFilterNode[] = first ? [first] : [];
    while (!this.atFilterBoundary()) {
      if (this.isWord(this.peek(), 'or')) break;
      if (this.isWord(this.peek(), 'and')) {
        const andTok = this.consume();
        if (this.atFilterBoundary()) {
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
      if (this.atFilterBoundary()) {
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
    if (tok.kind === 'lparen') return this.parseParenthesized(tok);
    if (tok.kind === 'string') {
      this.consume();
      return { type: 'text', value: tok.value };
    }
    if (tok.kind === 'word') return this.parseWordPrimary(tok);
    throw new TelemetryQueryError(`Unexpected token "${tok.value}"`, tok.offset);
  }

  private parseParenthesized(openTok: IQueryToken): TFilterNode | null {
    this.consume();
    if (this.peek()?.kind === 'rparen') {
      throw new TelemetryQueryError('Empty parentheses in query', openTok.offset);
    }
    const inner = this.parseOr();
    if (this.peek()?.kind !== 'rparen') {
      throw new TelemetryQueryError('Missing closing ")"', openTok.offset);
    }
    this.consume();
    return inner;
  }

  private parseWordPrimary(tok: IQueryToken): TFilterNode | null {
    if (tok.value.toLowerCase().startsWith('has:') && tok.value.length > 4) {
      this.consume();
      return { type: 'exists', field: TelemetryQueryFields.resolveQueryField(tok.value.slice(4), tok.offset + 4) };
    }
    if (this.peek(1)?.kind === 'op') {
      return this.parseComparison();
    }
    this.consume();
    return { type: 'text', value: tok.value };
  }

  private parseComparison(): TFilterNode | null {
    const fieldTok = this.consume();
    const opTok = this.consume();
    const valTok = this.peek();
    if (!valTok || (valTok.kind !== 'word' && valTok.kind !== 'string')) {
      throw new TelemetryQueryError(`Expected value after "${fieldTok.value} ${opTok.value}"`, opTok.offset);
    }
    this.consume();
    const op = opTok.value as TCompareOp;

    if (fieldTok.value.toLowerCase() === 'last') {
      if (this.inFilterArgument) throw new TelemetryQueryError('Use "last" before the first pipe', fieldTok.offset);
      if (op !== '=') {
        throw new TelemetryQueryError('Field "last" only supports "=" (e.g. last=1h, last=24h, last=all)', opTok.offset);
      }
      this.timeRange = TelemetryTimeRangeParser.parseLastRange(valTok.value, valTok.offset);
      return null;
    }

    const field = TelemetryQueryFields.resolveQueryField(fieldTok.value, fieldTok.offset);
    if (field.kind === 'system' && field.field === 'ts') {
      const parsedTs = TelemetryTimeRangeParser.parseTimestampOperand(valTok.value, valTok.offset, this.nowMs);
      this.hasTsFilter = true;
      return { type: 'compare', field, op, value: valTok.value, timestampIso: parsedTs.iso, timestampMs: parsedTs.ms };
    }
    return this.buildFieldCompare(field, op, valTok);
  }

  private buildFieldCompare(field: ReturnType<typeof TelemetryQueryFields.resolveQueryField>, op: TCompareOp, valTok: IQueryToken): TFilterNode {
    if (!valTok.quoted && valTok.value === '*') {
      if (op === '=') return { type: 'exists', field };
      if (op === '!=') return { type: 'not', item: { type: 'exists', field } };
      throw new TelemetryQueryError(`Wildcard "*" cannot be used with "${op}"`, valTok.offset);
    }
    const isRangeOp = op === '>' || op === '>=' || op === '<' || op === '<=';
    if (isRangeOp || TelemetryQueryFields.isNumericSystemField(field)) {
      const numericValue = TelemetryTimeRangeParser.parseNumericOperand(valTok.value, field, valTok.offset);
      return { type: 'compare', field, op, value: valTok.value, numericValue };
    }
    return { type: 'compare', field, op, value: valTok.value };
  }
}
