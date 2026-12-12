/**
 * @doc Theme
 *
 * Wraps a part of the page — usually all of it, from the prefab every page of the site starts
 * from — and gives every block inside the colours, fonts and corner radius of the active theme, as
 * CSS variables. One theme block holds one or more themes (light and dark, say) over one set of
 * variables: it names the default, follows the reader's system if told to, and remembers the
 * reader's own pick in their browser. It draws no box of its own, only its children show. A
 * {@link themeSwitch} inside lets the reader change it.
 */

/**
 * @topic Variables and roles
 *
 * Every variable lands on the theme's element as `--theme-<key>`, read by a style as
 * `var(--theme-<key>)`; the styler offers them by name. Eleven keys are roles the kit's blocks
 * read on their own: `background`, `text`, `muted`, `muted-text`, `primary`, `primary-text`,
 * `accent`, `border`, `radius`, `font-body`, `font-heading`. A {@link button}'s fill is `primary`,
 * a {@link card}'s frame is `border` and its corners `radius`, a {@link heading} takes
 * `font-heading`. A role removed from the variables leaves the blocks with the kit's own look for
 * it. Variables of the site's own — a brand colour, a second accent — are for the author's styles.
 * A font variable marked `google` is fetched from Google Fonts by its family name; the page's head
 * gets the link.
 */

/**
 * @topic Which theme is on
 *
 * `defaultTheme` is on when nothing else decides. With `followSystem`, the reader's system — light
 * or dark — picks the theme of that scheme instead, where there is one. A pick made through a theme
 * switch wins over both and is kept in the reader's browser under `storageKey`; the same name on
 * every page shares one pick, and a short script in the head applies it before the page paints, so
 * nothing flashes. With `paintPage` on the page's own background and the browser's controls follow
 * the theme too; off, only the blocks inside do.
 */

/**
 * @topic In the editor
 *
 * The canvas gets a control among its tools to look at the page in any of the theme's themes — the
 * author's view, never kept for readers; it appears once the block holds two themes or more. The
 * form has two halves: the themes as tabs, each with its name, light or dark and the default mark,
 * and the variables with their value in the theme picked. A new theme starts as a copy of the one
 * on screen.
 */

/**
 * @pitfall Names the theme cannot render
 *
 * Theme ids, variable keys and the storage name are lowercase letters, digits and dashes, starting
 * with a letter, 32 characters at most. A theme or a variable with another name is dropped from
 * the page silently; a `defaultTheme` naming no theme falls back to the first; a block whose themes
 * are all dropped renders no theme at all, and the blocks show the kit's own look. Values are plain
 * CSS: a colour as `#rrggbb`, a font as its family name alone.
 */

// Theme node: wraps a part of the page — the whole of it, from the root — and puts the active
// theme's variables (`--theme-<key>`) on its element, which every block inside inherits. It
// renders no box of its own (`display: contents`): only its children show. The themes, the
// system-following and the reader's pick are CSS rendered on the server (@mosetta/core theme.ts);
// the blocks inside get the THEME CONTROL through DI (`useTheme` in @mosetta/react) to list the
// themes and switch. Declared once: a project keeps it in a prefab and wraps its pages in it.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  defineComponentSide,
  PALETTE_PREVIEW,
  useAddToHead,
  useChildren,
  useDi,
  useDiOptional,
  useNode,
  usePreviewType,
  useSettings,
} from '@mosetta/react';
import { ProvideDiScope, ThemeControl, THEME_TOKEN, useDiScope } from '@mosetta/react/internal';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { REF_VIEWS_TOKEN } from '@mosetta/runtime/client';
import {
  cleanThemeSettings,
  defaultThemeSettings,
  THEME_ATTRIBUTE,
  themeChoiceScript,
  themeCss,
  themeFontsHref,
} from '@mosetta/core/internal';
import { IThemeSettings } from './themeCommon';
import './theme.styles.css';
import './themePreview.styles.css';

function ThemeSpecimen({ settings }: { readonly settings: IThemeSettings }) {
  const active = settings.themes.find((t) => t.id === settings.defaultTheme) ?? settings.themes[0];
  const themeCount = settings.themes.length;
  const varCount = settings.variables.length;
  return (
    <div className="ui-theme-specimen">
      <div className="ui-theme-specimen__header">
        <span className="ui-theme-specimen__title">{`Theme · ${active?.label ?? 'Default'}`}</span>
        <span className="ui-theme-specimen__meta">{`${themeCount} ${themeCount === 1 ? 'theme' : 'themes'} · ${varCount} tokens`}</span>
      </div>
      <div className="ui-theme-specimen__swatches"
           aria-hidden="true">
        <span className="ui-theme-specimen__swatch ui-theme-specimen__swatch--bg" />
        <span className="ui-theme-specimen__swatch ui-theme-specimen__swatch--primary" />
        <span className="ui-theme-specimen__swatch ui-theme-specimen__swatch--accent" />
        <span className="ui-theme-specimen__swatch ui-theme-specimen__swatch--muted" />
      </div>
      <p className="ui-theme-specimen__desc">Provides colours, fonts and corner radius to nested blocks.</p>
    </div>
  );
}

const NO_SUBSCRIPTION = () => () => {};
const EMPTY: Readonly<Record<string, unknown>> = Object.freeze({});
const NO_VIEWS = () => EMPTY;

export default defineComponentSide<IThemeSettings>({
  Component() {
    const raw = useSettings<IThemeSettings>();
    const { id } = useNode();
    const children = useChildren({ max: 'many' });
    const rawKey = JSON.stringify(raw);
    const settings = useMemo(() => cleanThemeSettings(raw) ?? defaultThemeSettings(), [rawKey]);

    // a palette specimen mounts in the EDITOR's own document: the theme stays on its element there —
    // it paints no page and reads no pick, or the editor itself would take the site's colours
    const inEditor = usePreviewType() === PALETTE_PREVIEW;
    const addToHead = useAddToHead();
    addToHead(`theme:${id}`, 'style', { 'data-mosetta-theme-css': id }, themeCss(id, inEditor ? { ...settings, paintPage: false } : raw));
    const fonts = themeFontsHref(raw);
    if (fonts) addToHead(`theme-fonts:${id}`, 'link', { rel: 'stylesheet', href: fonts });
    // the reader's kept pick reaches the page before the body paints — keyed by the site-wide
    // name, so two themes sharing it write one script
    if (!inEditor) addToHead(`theme-choice:${settings.storageKey}`, 'script', {}, themeChoiceScript(settings.storageKey));

    // the control lives in this block's OWN scope: every block inside resolves it up the chain
    const di = useDi(DI_CONTAINER_TOKEN);
    const parentScope = useDiScope();
    const [control] = useState(() => new ThemeControl(settings));
    const [scope] = useState(() => {
      const own = new BlockScope(parentScope);
      di.registerScope(own);
      di.registerValueOfToken(THEME_TOKEN, control, own);
      return own;
    });
    useEffect(() => () => {
      di.disposeScope(scope);
      control.dispose();
    }, [di, scope, control]);
    useEffect(() => control.update(settings), [control, settings]);
    // the browser it renders in (a preview frame is another window): its storage and its system
    const element = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const view = element.current?.ownerDocument.defaultView;
      if (view && !inEditor) control.start(view);
    }, [control, inEditor]);
    // the editor's canvas shows the page in the theme its control picked (`theme:<storage name>`
    // among the author's views — a live page has none)
    const views = useDiOptional(REF_VIEWS_TOKEN);
    const viewsSnapshot = useSyncExternalStore(views?.subscribe ?? NO_SUBSCRIPTION, views?.snapshot ?? NO_VIEWS, views?.snapshot ?? NO_VIEWS);
    const previewed = (viewsSnapshot[`theme:${settings.storageKey}`] as { id?: unknown } | null | undefined)?.id;
    useEffect(() => control.preview(typeof previewed === 'string' ? previewed : null), [control, previewed]);

    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <div ref={element}
           className="ui-theme"
           {...{ [THEME_ATTRIBUTE]: id }}>
        <ProvideDiScope scope={scope}>{inEditor && empty ? <ThemeSpecimen settings={settings} /> : children}</ProvideDiScope>
      </div>
    );
  },
  // the canvas offers the author a pick of theme among its tools (the editor facet's `chrome`)
  editorChrome: true,
  defaultSettings() {
    return defaultThemeSettings();
  },
});
