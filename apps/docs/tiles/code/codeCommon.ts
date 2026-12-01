import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ICodeSettings {
  readonly code: string;
  readonly language: string;
  readonly title?: string;
  readonly styles?: TStyles;
}

export const CODE_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Code block' },
];

const LANGUAGE_LABEL_RE = /^[\w+#.-]{1,24}$/;

export type TTokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'type' | 'number' | 'key';

export interface ICodeToken {
  readonly kind: TTokenKind;
  readonly text: string;
}

const JS_KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function', 'return',
  'async', 'await', 'class', 'extends', 'implements', 'interface', 'type', 'readonly',
  'new', 'if', 'else', 'for', 'of', 'in', 'while', 'switch', 'case', 'try', 'catch',
  'throw', 'true', 'false', 'null', 'undefined', 'public', 'private', 'protected',
]);

const BASH_KEYWORDS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'curl', 'sh', 'cd', 'git', 'docker', 'mosetta', 'export',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'IF', 'NOT', 'EXISTS', 'PRIMARY', 'KEY', 'TEXT', 'INTEGER', 'AS', 'COUNT', 'OR', 'IGNORE',
]);

const TOKEN_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$-]*\b)/g;

/** Validates and formats the short code-block language badge shown above a sample. */
export class CodeLabelFormatter {
  static format(language: unknown): string {
    return typeof language === 'string' && LANGUAGE_LABEL_RE.test(language) ? language : '';
  }
}

/** Zero-dependency tokenizer for Fumadocs-style syntax highlighting across TS, JSON, Bash, and SQL. */
export class SyntaxHighlighter {
  static tokenize(code: string, language: string): readonly ICodeToken[] {
    const lang = language.toLowerCase();
    if (!code || !lang || lang === 'text' || lang === 'txt') return [{ kind: 'plain', text: code }];
    const tokens: ICodeToken[] = [];
    let last = 0;
    for (const match of code.matchAll(TOKEN_RE)) {
      const start = match.index ?? 0;
      if (start > last) tokens.push({ kind: 'plain', text: code.slice(last, start) });
      tokens.push({ kind: SyntaxHighlighter.classifyMatch(match, code, lang), text: match[0] });
      last = start + match[0].length;
    }
    if (last < code.length) tokens.push({ kind: 'plain', text: code.slice(last) });
    return tokens;
  }

  private static classifyMatch(match: RegExpMatchArray, code: string, lang: string): TTokenKind {
    const [full, comment, str, num, word] = match;
    if (comment) {
      const isHashComment = comment.startsWith('#') && !['bash', 'sh', 'shell', 'yaml', 'yml'].includes(lang);
      return isHashComment ? 'plain' : 'comment';
    }
    if (str) {
      const end = (match.index ?? 0) + full.length;
      const isJsonKey = (lang === 'json' || lang === 'jsonc') && code.slice(end).trimStart().startsWith(':');
      return isJsonKey ? 'key' : 'string';
    }
    if (num) return 'number';
    return word ? SyntaxHighlighter.classifyWord(word, lang) : 'plain';
  }

  private static classifyWord(word: string, lang: string): TTokenKind {
    if (['bash', 'sh', 'shell'].includes(lang)) return BASH_KEYWORDS.has(word) ? 'keyword' : 'plain';
    if (lang === 'sql') return SQL_KEYWORDS.has(word.toUpperCase()) ? 'keyword' : 'plain';
    if (JS_KEYWORDS.has(word)) return 'keyword';
    if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) return 'type';
    return 'plain';
  }
}
