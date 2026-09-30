// The styler's vocabulary: which properties a user may set, what a value may contain, and the
// stylesheet a node's styles become — a rule per part and state, weighty enough to beat the
// block's own css, safe to ship as raw inner html of a <style>. And the theme: colours and fonts
// as custom properties, Google fonts linked.
import { describe, expect, it } from 'vitest';
import { cleanStyles, cleanStyleValue, googleFontsHref, STYLE_ATTRIBUTE, stylePartKey, stylerCss, themeCss } from '../../core/src/styler';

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

describe('theme', () => {
  it('colours and fonts become custom properties; unfit names and values are left out', () => {
    const css = themeCss({ colors: [{ name: 'ink', value: '#1b1f33' }, { name: 'Bad Name', value: 'red' }, { name: 'x', value: 'red;}' }], fonts: [{ name: 'display', family: 'Bricolage Grotesque' }, { name: 'bad', family: 'x"}' }] });
    expect(css).toBe(':root{--theme-color-ink:#1b1f33;--theme-font-display:"Bricolage Grotesque",ui-sans-serif,system-ui,sans-serif}');
    expect(themeCss({})).toBe('');
  });

  it('one Google Fonts stylesheet for the fonts that ask for it', () => {
    expect(googleFontsHref({ fonts: [{ name: 'a', family: 'Inter', google: true }, { name: 'b', family: 'Georgia' }, { name: 'c', family: 'Bricolage Grotesque', google: true }] }))
      .toBe('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Bricolage+Grotesque:wght@400;500;600;700&display=swap');
    expect(googleFontsHref({ fonts: [{ name: 'b', family: 'Georgia' }] })).toBeNull();
  });
});

describe('the current state', () => {
  it('styles the link to where the reader is — the element marked aria-current', () => {
    expect(stylerCss('n', { root: { current: { background: '#eee' } } })).toBe('[data-mosetta-style="n.root"]:not(#\\#)[aria-current]{background:#eee}');
  });
});
