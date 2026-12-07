/**
 * @ui-surface cabinet.shell — Cabinet page layout shell, header, and account actions
 * @ui-case cabinet.shell.auth-consent-and-keys [browser] — Account consent grants or denies OAuth authorization and mints or revokes project program tokens
 * @ui-case cabinet.shell.theme-toggle [browser] — Cabinet opens in dark theme by default, toggles light and dark in header, and preserves choice across reload and into Workbench
 * @ui-case cabinet.shell.stable-header — Cabinet header shows fixed-height skeleton while loading, hides account links when signed out or failed, renders flat authenticated actions with single-flight sign-out, and collapses to compact icons below 640px
 */
import { defineRootComponentSide } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';

// The ROOT component module: the page tree's root references this facet; the
// framework DefaultRootComponent does DI birth + children render, and the pair carries the
// mounting with it — the script facet only calls it, and a host (the editor's palette) can call
// the same member to put a tree of its own somewhere else. Custom chrome: reactRoot(MyChrome).
export default defineRootComponentSide(defaultReactRoot);
