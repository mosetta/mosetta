// Theme node: wraps a part of the page — the whole of it, from the root — and puts the active
// theme's variables (`--theme-<key>`) on its element, which every block inside inherits. It
// renders no box of its own (`display: contents`): only its children show. The themes, the
// system-following and the reader's pick are CSS rendered on the server (@mosetta/core theme.ts);
// the blocks inside get the THEME CONTROL through DI (`useTheme` in @mosetta/react) to list the
// themes and switch. Declared once: a project keeps it in a prefab and wraps its pages in it.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  defineComponentModule,
  PALETTE_PREVIEW,
  ProvideDiScope,
  ThemeControl,
  THEME_TOKEN,
  useAddToHead,
  useChildren,
  useDi,
  useDiOptional,
  useDiScope,
  useNode,
  usePreviewType,
  useSettings,
} from '@mosetta/react';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { REF_VIEWS_TOKEN } from '@mosetta/runtime/client';
import {
  cleanThemeSettings,
  defaultThemeSettings,
  THEME_ATTRIBUTE,
  themeChoiceScript,
  themeCss,
  themeFontsHref,
} from '@mosetta/core';
import { IThemeSettings } from './themeCommon';
import './theme.styles.css';

const NO_SUBSCRIPTION = () => () => {};
const EMPTY: Readonly<Record<string, unknown>> = Object.freeze({});
const NO_VIEWS = () => EMPTY;

export default defineComponentModule<IThemeSettings>({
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

    return (
      <div ref={element}
           className="ui-theme"
           {...{ [THEME_ATTRIBUTE]: id }}>
        <ProvideDiScope scope={scope}>{children}</ProvideDiScope>
      </div>
    );
  },
  // the canvas offers the author a pick of theme among its tools (the editor facet's `chrome`)
  editorChrome: true,
  defaultSettings() {
    return defaultThemeSettings();
  },
});
