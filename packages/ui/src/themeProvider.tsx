import { useState, useEffect, useRef, useSyncExternalStore, type ReactElement, type ReactNode } from 'react';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi, useDiOptional, useNode, useAddToHead, usePreviewType, PALETTE_PREVIEW } from '@mosetta/react';
import { ProvideDiScope, ThemeControl, THEME_TOKEN, useDiScope } from '@mosetta/react/internal';
import { REF_VIEWS_TOKEN } from '@mosetta/runtime/client';
import { type IThemeSettings, THEME_ATTRIBUTE, themeChoiceScript, themeCss, themeFontsHref } from '@mosetta/core/internal';

export { cleanThemeSettings, defaultThemeSettings, THEME_ROLES, themeVariable } from '@mosetta/core/internal';
export type { IThemeSettings, IThemeVariable, IThemeVariant, TThemeVariableKind } from '@mosetta/core/internal';

const NO_SUBSCRIPTION = () => () => {};
const EMPTY: Readonly<Record<string, unknown>> = Object.freeze({});
const NO_VIEWS = () => EMPTY;

/** Attach a theme to this subtree, including its pre-paint CSS and editor preview state. */
export function ThemeProvider({ settings, children, className }: {
  settings: IThemeSettings;
  children: ReactNode;
  className?: string;
}): ReactElement {
  const { id } = useNode();
  // a palette specimen mounts in the EDITOR's own document: the theme stays on its element there —
  // it paints no page and reads no pick, or the editor itself would take the site's colours
  const inEditor = usePreviewType() === PALETTE_PREVIEW;
  const addToHead = useAddToHead();
  addToHead(`theme:${id}`, 'style', { 'data-mosetta-theme-css': id }, themeCss(id, inEditor ? { ...settings, paintPage: false } : settings));
  const fonts = themeFontsHref(settings);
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
         className={className}
         {...{ [THEME_ATTRIBUTE]: id }}>
      <ProvideDiScope scope={scope}>{children}</ProvideDiScope>
    </div>
  );
}
