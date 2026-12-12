import { TelemetryQueryError } from './errors';
import type { IQueryTokenCursor } from './queryPipeParser';
import { TelemetryQueryFields } from './queryTypes';
import type { IAggregateSpec, IQueryFunnelSpec, IQueryFunnelStep, TFilterNode } from './queryTypes';

export const QUERY_MAX_FUNNEL_STEPS = 6;

export interface IQuerySequenceCursor extends IQueryTokenCursor {
  parseFilterArgument?(): TFilterNode | null;
  sourceText?(from: number, to: number): string;
}

/** Parses the MQL pipe operands which contain nested predicates or a comparison window. */
export class TelemetryQuerySequenceParser {
  private readonly cursor: IQuerySequenceCursor;

  constructor(cursor: IQuerySequenceCursor) {
    this.cursor = cursor;
  }

  parseCompare(offset: number): NonNullable<IAggregateSpec['compare']> {
    const token = this.cursor.peek();
    const value = token?.value.toLowerCase();
    if (token?.kind !== 'word' || (value !== 'prev' && value !== '24h' && value !== '7d')) {
      throw new TelemetryQueryError('Expected "prev", "24h", or "7d" after "compare"', offset);
    }
    this.cursor.consume();
    return value;
  }

  parseFilterArgument(offset: number): IQueryFunnelStep {
    const open = this.cursor.peek();
    if (open?.kind !== 'lparen') throw new TelemetryQueryError('Expected a filter in parentheses', offset);
    this.cursor.consume();
    if (this.cursor.peek()?.kind === 'rparen') {
      throw new TelemetryQueryError('Expected a non-empty filter', open.offset);
    }
    const filter = this.cursor.parseFilterArgument?.();
    const close = this.cursor.peek();
    if (!filter || close?.kind !== 'rparen') {
      throw new TelemetryQueryError('Expected a filter ending with ")"', open.offset);
    }
    this.cursor.consume();
    const label = this.cursor.sourceText?.(open.offset + 1, close.offset).trim() ?? '';
    return { filter, label };
  }

  parseFunnel(offset: number): IQueryFunnelSpec {
    const steps = [this.parseFilterArgument(offset)];
    while (this.cursor.peek()?.kind === 'arrow') {
      const arrow = this.cursor.consume();
      if (steps.length >= QUERY_MAX_FUNNEL_STEPS) {
        throw new TelemetryQueryError(`A funnel supports at most ${QUERY_MAX_FUNNEL_STEPS} steps`, arrow.offset);
      }
      steps.push(this.parseFilterArgument(arrow.offset));
    }
    if (steps.length < 2) throw new TelemetryQueryError('A funnel requires at least two steps separated by "->"', offset);
    if (!this.cursor.isWord(this.cursor.peek(), 'by')) return { steps };
    const by = this.cursor.consume();
    const field = this.cursor.peek();
    if (field?.kind !== 'word') throw new TelemetryQueryError('Expected a field after "by"', by.offset);
    this.cursor.consume();
    return { steps, groupBy: TelemetryQueryFields.resolveQueryField(field.value, field.offset) };
  }
}
