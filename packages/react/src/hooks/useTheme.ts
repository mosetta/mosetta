/**
 * @doc useTheme
 *
 * What a theme block hands to the blocks inside it: the themes there are, the one that is on, and
 * the way to switch. `useTheme()` answers `{ themes, active, chosen, followSystem, select }` — or
 * null outside any theme, where a block offers nothing. `select(id)` picks a theme and keeps the
 * pick in the reader's browser for the next visit; `select(null)` goes back to the system's
 * scheme, or the theme's default. The pick is put on the document root, where the theme's CSS
 * reads it, so a block never styles itself by the theme: it uses the theme's CSS variables.
 */

/**
 * @pitfall The first render knows no pick
 *
 * Until the page has started in the browser the control knows neither the reader's pick nor the
 * system's scheme — exactly what the server knew — so the first browser render agrees with the
 * server's and hydration is clean; a small script in the head has already put the right theme on
 * screen meanwhile. Do not read `active` to decide markup that must be right before hydration.
 */

// THE THEME CONTROL: what a theme block hands to the blocks inside it through DI — the themes
// there are, the one that is on, and the way to switch. A theme switcher (or any block) picks one;
// the pick is kept in the reader's browser and put on the document root, where the theme's CSS
// reads it (see @mosetta/core theme.ts). Blocks outside any theme get null and offer nothing.
//
//   const theme = useTheme();
//   theme?.select('dark');   // kept for the next visit
//   theme?.select(null);     // back to the system's (or the default)
import { useCallback, useSyncExternalStore } from 'react';
import { SingleDiToken } from '@mosetta/di';
import { activeThemeId, themeChoiceAttribute, themeStorageName } from '@mosetta/core/internal';
import type { IThemeSettings, TColorScheme } from '@mosetta/core/internal';
import { useDiOptional } from './di';

export interface IThemeOption {
  readonly id: string;
  readonly label: string;
  readonly scheme: TColorScheme;
}

export interface IThemeState {
  readonly themes: readonly IThemeOption[];
  /** the theme that is on */
  readonly active: string;
  /** the reader's pick; null — the theme is decided for them (the system's, or the default) */
  readonly chosen: string | null;
  readonly followSystem: boolean;
}

export interface IThemeControl {
  snapshot(): IThemeState;
  /** what the server rendered — what a block hydrates with */
  serverSnapshot(): IThemeState;
  subscribe(listener: () => void): () => void;
  /** pick a theme, kept for the next visit; null — back to the system's, or the default */
  select(id: string | null): void;
}

export const THEME_TOKEN = new SingleDiToken<IThemeControl>('@mosetta/react/theme');

const DARK_QUERY = '(prefers-color-scheme: dark)';

/**
 * The control a theme block owns. Until `start` it knows neither the reader's pick nor the system
 * — exactly what a server render knows — so the first browser render agrees with the server's and
 * hydration is clean; the head script has already put the right theme on screen meanwhile.
 */
export class ThemeControl implements IThemeControl {
  private chosen: string | null = null;

  /** the theme the EDITOR shows this page in (its canvas control) — never kept, never the reader's */
  private previewed: string | null = null;

  private system: TColorScheme | null = null;

  private view: Window | null = null;

  private state: IThemeState;

  private readonly listeners = new Set<() => void>();

  private stopWatching: (() => void) | null = null;

  /** what the server rendered: neither the pick nor the system known */
  private serverState: IThemeState;

  constructor(private settings: IThemeSettings) {
    this.state = this.compute();
    this.serverState = this.state;
  }

  readonly snapshot = (): IThemeState => this.state;

  /**
   * The state a block HYDRATES with — the server's, whatever the browser knows by then: a block
   * hydrated late (its module loaded after the theme started) would otherwise render the pick over
   * the server's markup, and react leaves mismatched attributes as the server wrote them.
   */
  readonly serverSnapshot = (): IThemeState => this.serverState;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** the browser this block renders in: the reader's kept pick and the system's scheme */
  start(view: Window): void {
    // a second start (an effect run again) replaces the first one's watch
    this.stopWatching?.();
    this.view = view;
    try {
      this.chosen = view.localStorage.getItem(themeStorageName(this.settings.storageKey));
    } catch {
      // fallback: storage denied (a sandboxed frame, blocked cookies) falls back to system/default theme
      this.chosen = null;
    }
    const media = view.matchMedia?.(DARK_QUERY);
    if (media) {
      this.system = media.matches ? 'dark' : 'light';
      const onChange = (e: MediaQueryListEvent) => {
        this.system = e.matches ? 'dark' : 'light';
        this.refresh();
      };
      media.addEventListener('change', onChange);
      this.stopWatching = () => media.removeEventListener('change', onChange);
    }
    this.refresh();
  }

  /** the theme block's settings changed (an author editing them) */
  update(settings: IThemeSettings): void {
    this.settings = settings;
    this.serverState = { ...this.compute(), active: activeThemeId(settings, null, null), chosen: null };
    this.refresh();
  }

  select(id: string | null): void {
    const known = id !== null && this.settings.themes.some((t) => t.id === id) ? id : null;
    this.chosen = known;
    const view = this.view;
    if (view) {
      const name = themeStorageName(this.settings.storageKey);
      const attribute = themeChoiceAttribute(this.settings.storageKey);
      try {
        if (known) view.localStorage.setItem(name, known);
        else view.localStorage.removeItem(name);
      } catch {
        // safe: storage denied — the chosen theme still holds for the active visit
      }
      if (known) view.document.documentElement.setAttribute(attribute, known);
      else view.document.documentElement.removeAttribute(attribute);
    }
    this.refresh();
  }

  /**
   * Show the page in this theme for the editor's canvas, or stop (null): the document root gets
   * the theme as if the reader had picked it, but nothing is kept — the reader's own pick, if
   * any, comes back when the preview stops.
   */
  preview(id: string | null): void {
    const known = id !== null && this.settings.themes.some((t) => t.id === id) ? id : null;
    if (known === this.previewed) return;
    this.previewed = known;
    const view = this.view;
    if (view) {
      const attribute = themeChoiceAttribute(this.settings.storageKey);
      const shown = known ?? this.chosen;
      if (shown) view.document.documentElement.setAttribute(attribute, shown);
      else view.document.documentElement.removeAttribute(attribute);
    }
    this.refresh();
  }

  /** stops watching the system; subscribers leave by their own unsubscribe */
  dispose(): void {
    this.stopWatching?.();
    this.stopWatching = null;
  }

  private compute(): IThemeState {
    const chosen = this.chosen && this.settings.themes.some((t) => t.id === this.chosen) ? this.chosen : null;
    return {
      themes: this.settings.themes.map(({ id, label, scheme }) => ({ id, label, scheme })),
      active: this.previewed ?? activeThemeId(this.settings, chosen, this.system),
      chosen,
      followSystem: this.settings.followSystem,
    };
  }

  private refresh(): void {
    const next = this.compute();
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}

const NOTHING = () => () => {};
const NONE = () => null;

/** the theme around this block, and the way to switch it — null outside any theme */
export function useTheme(): (IThemeState & { select(id: string | null): void }) | null {
  const control = useDiOptional(THEME_TOKEN);
  const state = useSyncExternalStore(control?.subscribe ?? NOTHING, control?.snapshot ?? NONE, control?.serverSnapshot ?? NONE);
  const select = useCallback((id: string | null) => control?.select(id), [control]);
  return state ? { ...state, select } : null;
}
