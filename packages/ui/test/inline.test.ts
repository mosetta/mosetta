// The inline grammar of a string setting: **bold**, *italic*, `code`, [label](url) — and NOTHING
// else. What is pinned: nesting, escapes, unclosed marks staying literal, unsafe links demoted to
// text, and the plain-text projection a translator or a search index reads.
import { describe, expect, it } from 'vitest';
import { InlineMarkup, isSafeHref, parseInline, plainTextOf } from '../src/inline';

const text = (t: string) => ({ kind: 'text', text: t });

describe('InlineMarkup.parse', () => {
  it('bold, italic (both marks), code and links, in a sentence', () => {
    expect(InlineMarkup.parse('a **b** c *d* e _f_ g `h` i [j](https://x.y) k')).toEqual([
      text('a '), { kind: 'bold', children: [text('b')] },
      text(' c '), { kind: 'italic', children: [text('d')] },
      text(' e '), { kind: 'italic', children: [text('f')] },
      text(' g '), { kind: 'code', text: 'h' },
      text(' i '), { kind: 'link', href: 'https://x.y', children: [text('j')] },
      text(' k'),
    ]);
  });

  it('nests: italic inside bold, marks inside a link label', () => {
    expect(InlineMarkup.parse('**a *b* c**')).toEqual([{ kind: 'bold', children: [text('a '), { kind: 'italic', children: [text('b')] }, text(' c')] }]);
    expect(InlineMarkup.parse('[**x**](/p)')).toEqual([{ kind: 'link', href: '/p', children: [{ kind: 'bold', children: [text('x')] }] }]);
  });

  it('an unclosed or empty mark is just characters — what was typed is what shows', () => {
    expect(InlineMarkup.parse('2 * 3 = 6')).toEqual([text('2 * 3 = 6')]);
    expect(InlineMarkup.parse('**oops')).toEqual([text('**oops')]);
    expect(InlineMarkup.parse('a ** b')).toEqual([text('a ** b')]);
    expect(InlineMarkup.parse('`')).toEqual([text('`')]);
    expect(InlineMarkup.parse('[not a link]')).toEqual([text('[not a link]')]);
    expect(InlineMarkup.parse('[label]()')).toEqual([text('[label]()')]);
  });

  it('escapes turn marks into literal characters', () => {
    expect(InlineMarkup.parse('\\*not italic\\* and \\`not code\\`')).toEqual([text('*not italic* and `not code`')]);
  });

  it('code swallows marks inside it', () => {
    expect(InlineMarkup.parse('`a **b** c`')).toEqual([{ kind: 'code', text: 'a **b** c' }]);
  });

  it('a link with an empty label shows its address; the plain projection drops every mark', () => {
    expect(InlineMarkup.parse('[](https://a.b)')).toEqual([{ kind: 'link', href: 'https://a.b', children: [text('https://a.b')] }]);
    expect(InlineMarkup.plainText(InlineMarkup.parse('**a** *b* `c` [d](/e) f'))).toBe('a b c d f');
    expect(plainTextOf(parseInline('**x**'))).toBe('x');
  });

  it('only web, mail, same-site and anchor targets are safe — script is not', () => {
    for (const ok of ['https://a.b', 'http://a.b/c?d', 'mailto:x@y.z', '/path', '#top', './rel', '../up']) {
      expect(InlineMarkup.isSafeHref(ok), ok).toBe(true);
      expect(isSafeHref(ok), ok).toBe(true);
    }
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:x', 'data:text/html,x', 'vbscript:x', 'ftp://x']) {
      expect(InlineMarkup.isSafeHref(bad), bad).toBe(false);
    }
  });
});

describe('InlineMarkup.wrapSelection: what the B / I / link buttons do to the field', () => {
  it('wraps the selection and lands the caret after the closing mark', () => {
    expect(InlineMarkup.wrapSelection({ value: 'hello world', start: 6, end: 11, kind: 'bold' })).toEqual({ next: 'hello **world**', caret: 15 });
    expect(InlineMarkup.wrapSelection({ value: 'hello world', start: 0, end: 5, kind: 'italic' })).toEqual({ next: '*hello* world', caret: 7 });
    expect(InlineMarkup.wrapSelection({ value: 'see docs', start: 4, end: 8, kind: 'link', href: 'https://d.io' })).toEqual({ next: 'see [docs](https://d.io)', caret: 24 });
  });

  it('an empty selection inserts a placeholder to overwrite', () => {
    expect(InlineMarkup.wrapSelection({ value: 'ab', start: 1, end: 1, kind: 'bold' }).next).toBe('a**bold**b');
    expect(InlineMarkup.wrapSelection({ value: 'ab', start: 1, end: 1, kind: 'italic' }).next).toBe('a*italic*b');
    expect(InlineMarkup.wrapSelection({ value: 'ab', start: 1, end: 1, kind: 'link', href: '/x' }).next).toBe('a[link](/x)b');
  });
});
