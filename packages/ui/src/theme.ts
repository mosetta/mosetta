// Cross-subdomain platform UI theme persistence and reactive hook for NovaContour (dark / light).
import { useCallback, useEffect, useState } from 'react';

export type TPlatformTheme = 'dark' | 'light';
export type TPlatformThemeScope = 'platform' | 'site';

export const PLATFORM_THEME_COOKIE = 'mosetta_theme';
export const PLATFORM_THEME_STORAGE_KEY = 'mosetta.theme';
export const SITE_THEME_STORAGE_KEY = 'mosetta.site.theme';
export const PLATFORM_THEME_LEGACY_DOCS_KEY = 'mosetta-docs-theme';
export const PLATFORM_THEME_DEFAULT: TPlatformTheme = 'dark';

const PARENT_DOMAINS = ['mosetta.org', 'mosetta.dev', 'mosetta.link'] as const;
const LISTENERS_SYMBOL = Symbol.for('mosetta.platform.theme.listeners.v2');
const COOKIE_MAX_AGE_SECONDS = 31536000;

type TThemeListener = (theme: TPlatformTheme) => void;

export interface IPlatformThemeOptions {
  readonly defaultTheme?: TPlatformTheme;
  readonly scope?: TPlatformThemeScope;
  readonly storageKey?: string;
  readonly isolated?: boolean;
}

interface IResolvedThemeTarget {
  readonly defaultTheme: TPlatformTheme;
  readonly scope: TPlatformThemeScope;
  readonly storageKey: string;
  readonly isolated: boolean | undefined;
}

function normalizeOptions(input?: TPlatformTheme | IPlatformThemeOptions): IResolvedThemeTarget {
  if (!input || typeof input === 'string') {
    return {
      defaultTheme: input ?? PLATFORM_THEME_DEFAULT,
      scope: 'platform',
      storageKey: PLATFORM_THEME_STORAGE_KEY,
      isolated: undefined,
    };
  }
  const scope: TPlatformThemeScope = input.scope ?? (input.storageKey ? 'site' : 'platform');
  const storageKey = input.storageKey ?? (scope === 'site' ? SITE_THEME_STORAGE_KEY : PLATFORM_THEME_STORAGE_KEY);
  return {
    defaultTheme: input.defaultTheme ?? PLATFORM_THEME_DEFAULT,
    scope,
    storageKey,
    isolated: input.isolated,
  };
}

function themeListeners(channel: string): Set<TThemeListener> {
  const host = globalThis as Record<symbol, Map<string, Set<TThemeListener>> | undefined>;
  let map = host[LISTENERS_SYMBOL];
  if (!map) {
    map = new Map<string, Set<TThemeListener>>();
    host[LISTENERS_SYMBOL] = map;
  }
  let set = map.get(channel);
  if (!set) {
    set = new Set<TThemeListener>();
    map.set(channel, set);
  }
  return set;
}

export interface IPlatformThemeState {
  readonly theme: TPlatformTheme;
  readonly setTheme: (next: TPlatformTheme) => void;
  readonly toggleTheme: () => void;
}

/** Shared NovaContour theme controller backed by parent-domain cookie (platform) or per-site storage (site). */
export class PlatformTheme {
  static parse(value: unknown): TPlatformTheme | null {
    if (value === 'dark' || value === 'light') return value;
    return null;
  }

  static isEmbeddedFrame(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      return window.self !== window.top;
    } catch {
      // safe: cross-origin frame access throws SecurityError, confirming embedded frame context
      return true;
    }
  }

  static cookieDomainFor(hostname: string): string | null {
    const clean = hostname.trim().toLowerCase().replace(/\.$/, '');
    if (!clean) return null;
    for (const root of PARENT_DOMAINS) {
      if (clean === root || clean.endsWith(`.${root}`)) return `.${root}`;
    }
    return null;
  }

  static readCookie(cookieHeader?: string): TPlatformTheme | null {
    let raw = cookieHeader;
    if (raw === undefined) {
      if (typeof document === 'undefined') return null;
      try {
        raw = document.cookie;
      } catch {
        // safe: document.cookie may throw in sandboxed iframes
        return null;
      }
    }
    if (!raw) return null;
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim();
      if (key !== PLATFORM_THEME_COOKIE) continue;
      const val = part.slice(eq + 1).trim();
      const parsed = PlatformTheme.parse(val);
      if (parsed) return parsed;
    }
    return null;
  }

  static readStorage(storageKey: string = PLATFORM_THEME_STORAGE_KEY): TPlatformTheme | null {
    if (typeof window === 'undefined') return null;
    try {
      const current = PlatformTheme.parse(window.localStorage.getItem(storageKey));
      if (current) return current;
      if (storageKey === PLATFORM_THEME_STORAGE_KEY || storageKey === 'mosetta.site.docs.theme') {
        return PlatformTheme.parse(window.localStorage.getItem(PLATFORM_THEME_LEGACY_DOCS_KEY));
      }
      return null;
    } catch {
      // safe: localStorage may be disabled in private browsing or sandboxed iframes
      return null;
    }
  }

  static resolve(input: TPlatformTheme | IPlatformThemeOptions = PLATFORM_THEME_DEFAULT): TPlatformTheme {
    const target = normalizeOptions(input);
    if (target.scope === 'site') {
      return PlatformTheme.readStorage(target.storageKey) ?? target.defaultTheme;
    }
    return PlatformTheme.readCookie() ?? PlatformTheme.readStorage(target.storageKey) ?? target.defaultTheme;
  }

  static buildCookieString(theme: TPlatformTheme, hostname: string, secure: boolean): string {
    const parts = [
      `${PLATFORM_THEME_COOKIE}=${theme}`,
      'Path=/',
      `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
      'SameSite=Lax',
    ];
    const domain = PlatformTheme.cookieDomainFor(hostname);
    if (domain) parts.push(`Domain=${domain}`);
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  static applyDocumentAttribute(theme: TPlatformTheme): void {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (!root) return;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  }

  static write(theme: TPlatformTheme, options?: Pick<IPlatformThemeOptions, 'scope' | 'storageKey'>): void {
    const target = normalizeOptions(options);
    PlatformTheme.applyDocumentAttribute(theme);
    if (target.scope === 'platform' && typeof document !== 'undefined' && typeof window !== 'undefined') {
      try {
        const hostname = window.location?.hostname ?? '';
        const secure = window.location?.protocol === 'https:';
        document.cookie = PlatformTheme.buildCookieString(theme, hostname, secure);
      } catch {
        // safe: cookie writes may be blocked in sandboxed frames
      }
    }
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(target.storageKey, theme);
      } catch {
        // safe: localStorage writes are best-effort
      }
    }
    for (const listener of themeListeners(target.storageKey)) {
      listener(theme);
    }
  }

  static subscribe(
    listener: (theme: TPlatformTheme) => void,
    options?: Pick<IPlatformThemeOptions, 'scope' | 'storageKey'>,
  ): () => void {
    const target = normalizeOptions(options);
    const listeners = themeListeners(target.storageKey);
    listeners.add(listener);
    if (typeof window === 'undefined') {
      return () => {
        listeners.delete(listener);
      };
    }
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== target.storageKey) return;
      const parsed = PlatformTheme.parse(event.newValue);
      if (parsed) listener(parsed);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener('storage', onStorage);
    };
  }

  /** Inline anti-FOUC script setting data-theme on documentElement before React hydration. */
  static bootstrapScript(options?: Pick<IPlatformThemeOptions, 'defaultTheme' | 'scope' | 'storageKey'>): string {
    const target = normalizeOptions(options);
    const safeKey = JSON.stringify(target.storageKey);
    const safeDefault = JSON.stringify(target.defaultTheme);
    if (target.scope === 'site') {
      const legacy = target.storageKey === 'mosetta.site.docs.theme'
        ? `||localStorage.getItem('${PLATFORM_THEME_LEGACY_DOCS_KEY}')`
        : '';
      return `(function(){try{var t=null;var emb=false;try{emb=window.self!==window.top;}catch(e){emb=true;}if(!emb){try{var s=localStorage.getItem(${safeKey})${legacy};if(s==='dark'||s==='light')t=s;}catch(e){}}t=t||${safeDefault};document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}})();`;
    }
    return `(function(){try{var c=document.cookie.match(/(?:^|;\\s*)${PLATFORM_THEME_COOKIE}=(dark|light)(?:;|$)/);var t=c?c[1]:null;if(!t){try{var s=localStorage.getItem('${PLATFORM_THEME_STORAGE_KEY}')||localStorage.getItem('${PLATFORM_THEME_LEGACY_DOCS_KEY}');if(s==='dark'||s==='light')t=s;}catch(e){}}t=t||${safeDefault};document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}})();`;
  }
}

export function usePlatformTheme(input: TPlatformTheme | IPlatformThemeOptions = PLATFORM_THEME_DEFAULT): IPlatformThemeState {
  const target = normalizeOptions(input);
  const isolated = target.isolated ?? PlatformTheme.isEmbeddedFrame();
  const { defaultTheme, scope, storageKey } = target;

  const [theme, setThemeState] = useState<TPlatformTheme>(() => {
    if (typeof window === 'undefined' || isolated) return defaultTheme;
    return PlatformTheme.resolve({ defaultTheme, scope, storageKey });
  });

  useEffect(() => {
    if (isolated) {
      PlatformTheme.applyDocumentAttribute(theme);
      return undefined;
    }
    const resolved = PlatformTheme.resolve({ defaultTheme, scope, storageKey });
    setThemeState(resolved);
    PlatformTheme.applyDocumentAttribute(resolved);
    return PlatformTheme.subscribe((next) => {
      setThemeState(next);
      PlatformTheme.applyDocumentAttribute(next);
    }, { scope, storageKey });
  }, [defaultTheme, scope, storageKey, isolated]);

  useEffect(() => {
    if (isolated) PlatformTheme.applyDocumentAttribute(theme);
  }, [isolated, theme]);

  const setTheme = useCallback((next: TPlatformTheme): void => {
    setThemeState(next);
    if (isolated) {
      PlatformTheme.applyDocumentAttribute(next);
      return;
    }
    PlatformTheme.write(next, { scope, storageKey });
  }, [isolated, scope, storageKey]);

  const toggleTheme = useCallback((): void => {
    setThemeState((current) => {
      const next: TPlatformTheme = current === 'dark' ? 'light' : 'dark';
      if (isolated) {
        PlatformTheme.applyDocumentAttribute(next);
      } else {
        PlatformTheme.write(next, { scope, storageKey });
      }
      return next;
    });
  }, [isolated, scope, storageKey]);

  return { theme, setTheme, toggleTheme };
}
