// Theming: what a theme block's settings become — CSS for every theme on its element (the
// default, the system's by a media query, the reader's pick by the root attribute, which wins),
// the page painted the same way, fonts linked, the pick restored before the body paints — and the
// control the blocks inside switch it with.
import { describe, expect, it } from 'vitest';
import {
  activeThemeId,
  cleanThemeSettings,
  defaultThemeSettings,
  THEME_ROLES,
  themeChoiceScript,
  themeCss,
  themeFontsHref,
} from '../../core/src/theme';
import type { IThemeSettings } from '../../core/src/theme';
import { ThemeControl } from '../../react/src/hooks/useTheme';

const two: IThemeSettings = {
  variables: [
    { key: 'background', label: 'Background', kind: 'color' },
    { key: 'text', label: 'Text', kind: 'color' },
    { key: 'font-body', label: 'Body', kind: 'font', google: true },
  ],
  themes: [
    { id: 'light', label: 'Light', scheme: 'light', values: { background: '#fff', text: '#111', 'font-body': 'Inter' } },
    { id: 'dark', label: 'Dark', scheme: 'dark', values: { background: '#000', text: '#eee', 'font-body': 'Bricolage Grotesque' } },
  ],
  defaultTheme: 'light',
  followSystem: true,
  storageKey: 'site',
  paintPage: true,
};

describe('theme css', () => {
  it('the default on the element, the system\'s by media query, the reader\'s pick last', () => {
    const css = themeCss('t1', two);
    const lines = css.split('\n');
    expect(lines[0]).toBe('[data-mosetta-theme="t1"]{--theme-background:#fff;--theme-text:#111;--theme-font-body:"Inter",ui-sans-serif,system-ui,sans-serif;color:var(--theme-text);font-family:var(--theme-font-body);color-scheme:light}');
    expect(lines[1], 'the page paints the default too').toBe(':root{background-color:#fff;color-scheme:light}');
    expect(css).toContain('@media (prefers-color-scheme:dark){:root:not([data-theme-site]) [data-mosetta-theme="t1"]{--theme-background:#000;');
    expect(css).toContain(':root:not([data-theme-site]){background-color:#000;color-scheme:dark}}');
    expect(css, 'the light system scheme IS the default — no rule for it').not.toContain('prefers-color-scheme:light');
    const pick = css.indexOf(':root[data-theme-site="dark"] [data-mosetta-theme="t1"]{');
    expect(pick > css.indexOf('@media'), 'a pick comes after the media rules and wins').toBe(true);
    expect(css).toContain(':root[data-theme-site="light"]{background-color:#fff;color-scheme:light}');
  });

  it('not following the system, not painting the page: only the element, only defaults and picks', () => {
    const css = themeCss('t1', { ...two, followSystem: false, paintPage: false });
    expect(css).not.toContain('@media');
    expect(css).not.toContain(':root{');
    expect(css.split('\n')).toHaveLength(3);
  });

  it('unsafe values and names are dropped; an id that could close the sheet renders nothing', () => {
    const dirty = { ...two, themes: [{ ...two.themes[0], values: { background: 'red;}body{x:y', text: '#111', 'font-body': 'x"}' } }] };
    const css = themeCss('t1', dirty);
    expect(css).not.toContain('red');
    expect(css, 'the font is not declared (a reference to it inherits harmlessly)').not.toContain('--theme-font-body:');
    expect(themeCss('a"]{', two)).toBe('');
    expect(themeCss('t1', { themes: [] })).toBe('');
    expect(cleanThemeSettings({ ...two, storageKey: 'Bad Key', defaultTheme: 'nope' })).toMatchObject({ storageKey: 'site', defaultTheme: 'light' });
  });

  it('fonts of every theme in one Google stylesheet; the choice script restores a sane pick only', () => {
    expect(themeFontsHref(two)).toBe('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Bricolage+Grotesque:wght@400;500;600;700&display=swap');
    expect(themeFontsHref({ ...two, variables: two.variables.map((v) => ({ ...v, google: false })) })).toBeNull();
    const script = themeChoiceScript('site');
    expect(script).toContain('localStorage.getItem("mosetta-theme:site")');
    expect(script).toContain('setAttribute("data-theme-site",t)');
    expect(themeChoiceScript('x");alert(1)//')).toBe('');
  });

  it('a fresh theme: every role in a light and a dark theme, following the system', () => {
    const fresh = defaultThemeSettings();
    expect(fresh.variables.map((v) => v.key)).toEqual(THEME_ROLES.map((r) => r.key));
    expect(fresh.themes.map((t) => [t.id, t.scheme])).toEqual([['light', 'light'], ['dark', 'dark']]);
    expect(fresh.followSystem).toBe(true);
  });
});

describe('which theme is on', () => {
  it('the pick, else the system\'s when followed, else the default', () => {
    expect(activeThemeId(two, 'dark', 'light')).toBe('dark');
    expect(activeThemeId(two, null, 'dark')).toBe('dark');
    expect(activeThemeId({ ...two, followSystem: false }, null, 'dark')).toBe('light');
    expect(activeThemeId(two, 'gone', null), 'a pick of a theme that no longer exists is no pick').toBe('light');
  });
});

describe('the theme control', () => {
  function fakeWindow(dark: boolean, kept: string | null = null) {
    const store = new Map<string, string>(kept ? [['mosetta-theme:site', kept]] : []);
    const attributes = new Map<string, string>();
    const listeners: ((e: { matches: boolean }) => void)[] = [];
    const view = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
      matchMedia: () => ({ matches: dark, addEventListener: (_: string, l: (e: { matches: boolean }) => void) => listeners.push(l), removeEventListener: () => {} }),
      document: { documentElement: { setAttribute: (k: string, v: string) => attributes.set(k, v), removeAttribute: (k: string) => attributes.delete(k) } },
    };
    return { view: view as unknown as Window, store, attributes, flip: (matches: boolean) => listeners.forEach((l) => l({ matches })) };
  }

  it('before start it knows what a server knows; then the system, then the reader\'s pick, kept', () => {
    const control = new ThemeControl(two);
    expect(control.snapshot().active, 'the server\'s answer: the default').toBe('light');
    const { view, store, attributes, flip } = fakeWindow(true);
    let told = 0;
    control.subscribe(() => {
      told += 1;
    });
    control.start(view);
    expect(control.snapshot()).toMatchObject({ active: 'dark', chosen: null });
    flip(false);
    expect(control.snapshot().active, 'the system changed its mind').toBe('light');
    control.select('dark');
    expect(control.snapshot()).toMatchObject({ active: 'dark', chosen: 'dark' });
    expect(store.get('mosetta-theme:site')).toBe('dark');
    expect(attributes.get('data-theme-site')).toBe('dark');
    control.select(null);
    expect(store.has('mosetta-theme:site')).toBe(false);
    expect(attributes.has('data-theme-site')).toBe(false);
    expect(told).toBe(4);
  });

  it('a kept pick comes back on start', () => {
    const control = new ThemeControl(two);
    control.start(fakeWindow(false, 'dark').view);
    expect(control.snapshot()).toMatchObject({ active: 'dark', chosen: 'dark' });
  });
});
