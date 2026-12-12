import { TelemetryQueryError } from './errors';
import type { IQueryToken, TQueryTokenKind } from './queryTypes';

const SINGLE_CHAR_TOKENS: Readonly<Record<string, TQueryTokenKind>> = {
  '(': 'lparen',
  ')': 'rparen',
  '|': 'pipe',
  ',': 'comma',
};

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isWordBoundary(input: string, index: number): boolean {
  const ch = input[index];
  if (isWhitespace(ch) || ch in SINGLE_CHAR_TOKENS) return true;
  if (ch === '=' || ch === '>' || ch === '<') return true;
  return ch === '!' && input[index + 1] === '=';
}

/** Lexer turning one-line telemetry query strings into positional tokens. */
export class TelemetryQueryLexer {
  private readonly input: string;

  private readonly tokens: IQueryToken[] = [];

  private pos = 0;

  constructor(input: string) {
    this.input = input;
  }

  static tokenize(input: string): IQueryToken[] {
    return new TelemetryQueryLexer(input).tokenize();
  }

  tokenize(): IQueryToken[] {
    const len = this.input.length;
    while (this.pos < len) {
      if (isWhitespace(this.input[this.pos])) {
        this.pos++;
        continue;
      }
      this.readNextToken();
    }
    return this.tokens;
  }

  private readNextToken(): void {
    const start = this.pos;
    const ch = this.input[start];

    const punctKind = SINGLE_CHAR_TOKENS[ch];
    if (punctKind) {
      this.tokens.push({ kind: punctKind, value: ch, offset: start });
      this.pos++;
      return;
    }
    if (ch === '-' && this.input[start + 1] === '>') {
      this.tokens.push({ kind: 'arrow', value: '->', offset: start });
      this.pos += 2;
      return;
    }
    if (this.tryReadOperator(start, ch)) return;
    if (ch === '"' || ch === '\'') {
      this.readQuotedString(start, ch);
      return;
    }
    if (this.tryReadUnaryMinus(start, ch)) return;
    this.readWord(start, ch);
  }

  private tryReadOperator(start: number, ch: string): boolean {
    const next = this.input[start + 1];
    if (ch === '!' && next === '=') {
      this.tokens.push({ kind: 'op', value: '!=', offset: start });
      this.pos += 2;
      return true;
    }
    if (ch === '>' || ch === '<') {
      const value = next === '=' ? `${ch}=` : ch;
      this.tokens.push({ kind: 'op', value, offset: start });
      this.pos += value.length;
      return true;
    }
    if (ch === '=') {
      this.tokens.push({ kind: 'op', value: '=', offset: start });
      this.pos += next === '=' ? 2 : 1;
      return true;
    }
    return false;
  }

  private readQuotedString(start: number, quote: string): void {
    const len = this.input.length;
    this.pos++;
    let out = '';
    while (this.pos < len) {
      const ch = this.input[this.pos];
      if (ch === '\\' && this.pos + 1 < len) {
        out += this.input[this.pos + 1];
        this.pos += 2;
        continue;
      }
      if (ch === quote) {
        this.pos++;
        this.tokens.push({ kind: 'string', value: out, offset: start, quoted: true });
        return;
      }
      out += ch;
      this.pos++;
    }
    throw new TelemetryQueryError('Unterminated quoted string', start);
  }

  private tryReadUnaryMinus(start: number, ch: string): boolean {
    if (ch !== '-') return false;
    const prev = this.tokens[this.tokens.length - 1];
    const next = this.input[start + 1];
    // Unary minus only when starting a token before a word, quote, or '(', not inside a negative number operand after an op
    if (prev?.kind === 'op' || !next || next === ' ' || next === '\t') return false;
    this.tokens.push({ kind: 'minus', value: '-', offset: start });
    this.pos++;
    return true;
  }

  private readWord(start: number, ch: string): void {
    const len = this.input.length;
    while (this.pos < len && !isWordBoundary(this.input, this.pos)) {
      this.pos++;
    }
    const word = this.input.slice(start, this.pos);
    if (!word) {
      throw new TelemetryQueryError(`Unexpected character "${ch}"`, start);
    }
    this.tokens.push({ kind: 'word', value: word, offset: start });
  }
}
