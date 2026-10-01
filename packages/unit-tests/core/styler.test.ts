// The styler's vocabulary: which properties a user may set, what a value may contain, and the
// stylesheet a node's styles become — a rule per part and state, weighty enough to beat the
// block's own css, safe to ship as raw inner html of a <style>.
import { describe, expect, it } from 'vitest';
import { cleanStyles, cleanStyleValue, STYLE_ATTRIBUTE, stylePartKey, stylerCss } from '../../core/src/styler';

describe('styler values', () => {
  it('keeps a plain value, refuses what could end a declaration, open a rule or reach off https', () => {
    expect(cleanStyleValue(' 16px ')).toBe('16px');
    expect(cleanStyleValue('var(--theme-color-ink)')).toBe('var(--theme-color-ink)');
    expect(cleanStyleValue('url(https://cdn.example/a.png) center / cover')).toBe('url(https://cdn.example/a.png) center / cover');
    for (const bad of ['red; background: blue', 'red}body{display:none', '@import x', '</style><script>', 'url(http://x)', 'url(javascript:1)', 'a/*b*/', 12, '']) {
      expect(cleanStyleValue(bad), String(bad)).toBeNull();
    }
  });

  it('keeps known parts, states and properties only', () => {
    expect(cleanStyles({ root: { base: { color: 'red', behavior: 'x', padding: '' }, focus: { color: 'blue' } }, 'Bad-Part': { base: { color: 'red' } } }))
      .toEqual({ root: { base: { color: 'red' } } });
    expect(cleanStyles(null)).toEqual({});
  });
});

describe('styler css', () => {
  it('a rule per part and state; the mobile one in a media query; an id-level weight', () => {
    const css = stylerCss('hero/title', { title: { base: { fontSize: '48px', letterSpacing: '-0.02em' }, hover: { color: 'var(--theme-color-accent)' }, mobile: { fontSize: '32px' } } });
    const sel = `[${STYLE_ATTRIBUTE}="hero/title.title"]:not(#\\#)`;
    expect(css).toContain(`${sel}{font-size:48px;letter-spacing:-0.02em}`);
    expect(css).toContain(`${sel}:hover{color:var(--theme-color-accent)}`);
    expect(css).toContain(`@media (max-width:640px){${sel}{font-size:32px}}`);
    expect(stylePartKey('hero/title', 'title')).toBe('hero/title.title');
  });

  it('nothing to say, nothing written; an id that could close the <style> writes nothing', () => {
    expect(stylerCss('n1', {})).toBe('');
    expect(stylerCss('n1</style><script>', { root: { base: { color: 'red' } } })).toBe('');
    expect(stylerCss('a"b', { root: { base: { color: 'red' } } })).toContain('[data-mosetta-style="a\\"b.root"]');
  });
});
