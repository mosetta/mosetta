// Theme node: wraps a part of the page — the whole of it, from the root — and puts the active
// theme's variables (`--theme-<key>`) on its element, which every block inside inherits. It
// renders no box of its own (`display: contents`): only its children show. The themes, the
// system-following and the reader's pick are CSS rendered on the server (@mosetta/core theme.ts);
// the blocks inside get the THEME CONTROL through DI (`useTheme` in @mosetta/react) to list the
// themes and switch. Declared once: a project keeps it in a prefab and wraps its pages in it.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  defineComponentModule,
  PALETTE_PREVIEW,
  ProvideDiScope,
  ThemeControl,
  THEME_TOKEN,
  useAddToHead,
  useChildren,
  useDi,
  useDiScope,
  useNode,
  usePreviewType,
  useSettings,
} from '@mosetta/react';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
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

    return (
      <div ref={element}
           className="ui-theme"
           {...{ [THEME_ATTRIBUTE]: id }}>
        <ProvideDiScope scope={scope}>{children}</ProvideDiScope>
      </div>
    );
  },
  defaultSettings() {
    return defaultThemeSettings();
  },
});
