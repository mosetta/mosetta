// Cross-subdomain platform UI theme persistence and reactive hook for NovaContour (dark / light).
import { useCallback, useEffect, useState } from 'react';

export type TPlatformTheme = 'dark' | 'light';

export const PLATFORM_THEME_COOKIE = 'mosetta_theme';
export const PLATFORM_THEME_STORAGE_KEY = 'mosetta.theme';
export const PLATFORM_THEME_LEGACY_DOCS_KEY = 'mosetta-docs-theme';
export const PLATFORM_THEME_DEFAULT: TPlatformTheme = 'dark';

const PARENT_DOMAINS = ['mosetta.org', 'mosetta.dev', 'mosetta.link'] as const;
const LISTENERS_SYMBOL = Symbol.for('mosetta.platform.theme.listeners');
const COOKIE_MAX_AGE_SECONDS = 31536000;

type TThemeListener = (theme: TPlatformTheme) => void;

function themeListeners(): Set<TThemeListener> {
  const host = globalThis as Record<symbol, Set<TThemeListener> | undefined>;
  let set = host[LISTENERS_SYMBOL];
  if (!set) {
    set = new Set<TThemeListener>();
    host[LISTENERS_SYMBOL] = set;
  }
  return set;
}

export interface IPlatformThemeState {
  readonly theme: TPlatformTheme;
  readonly setTheme: (next: TPlatformTheme) => void;
  readonly toggleTheme: () => void;
}

/** Shared NovaContour theme controller backed by parent-domain cookie with localStorage fallback. */
export class PlatformTheme {
  static parse(value: unknown): TPlatformTheme | null {
    if (value === 'dark' || value === 'light') return value;
    return null;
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

  static readStorage(): TPlatformTheme | null {
    if (typeof window === 'undefined') return null;
    try {
      const current = PlatformTheme.parse(window.localStorage.getItem(PLATFORM_THEME_STORAGE_KEY));
      if (current) return current;
      return PlatformTheme.parse(window.localStorage.getItem(PLATFORM_THEME_LEGACY_DOCS_KEY));
    } catch {
      // safe: localStorage may be disabled in private browsing or sandboxed iframes
      return null;
    }
  }

  static resolve(fallback: TPlatformTheme = PLATFORM_THEME_DEFAULT): TPlatformTheme {
    return PlatformTheme.readCookie() ?? PlatformTheme.readStorage() ?? fallback;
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

  static write(theme: TPlatformTheme): void {
    PlatformTheme.applyDocumentAttribute(theme);
    if (typeof document !== 'undefined' && typeof window !== 'undefined') {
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
        window.localStorage.setItem(PLATFORM_THEME_STORAGE_KEY, theme);
      } catch {
        // safe: localStorage writes are best-effort
      }
    }
    for (const listener of themeListeners()) {
      listener(theme);
    }
  }

  static subscribe(listener: (theme: TPlatformTheme) => void): () => void {
    const listeners = themeListeners();
    listeners.add(listener);
    if (typeof window === 'undefined') {
      return () => {
        listeners.delete(listener);
      };
    }
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== PLATFORM_THEME_STORAGE_KEY) return;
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
  static bootstrapScript(): string {
    return `(function(){try{var c=document.cookie.match(/(?:^|;\\s*)${PLATFORM_THEME_COOKIE}=(dark|light)(?:;|$)/);var t=c?c[1]:null;if(!t){try{var s=localStorage.getItem('${PLATFORM_THEME_STORAGE_KEY}')||localStorage.getItem('${PLATFORM_THEME_LEGACY_DOCS_KEY}');if(s==='dark'||s==='light')t=s;}catch(e){}}t=t||'${PLATFORM_THEME_DEFAULT}';document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}})();`;
  }
}

export function usePlatformTheme(defaultTheme: TPlatformTheme = PLATFORM_THEME_DEFAULT): IPlatformThemeState {
  const [theme, setThemeState] = useState<TPlatformTheme>(() => {
    if (typeof window === 'undefined') return defaultTheme;
    return PlatformTheme.resolve(defaultTheme);
  });

  useEffect(() => {
    const resolved = PlatformTheme.resolve(defaultTheme);
    setThemeState(resolved);
    PlatformTheme.applyDocumentAttribute(resolved);
    return PlatformTheme.subscribe((next) => {
      setThemeState(next);
      PlatformTheme.applyDocumentAttribute(next);
    });
  }, [defaultTheme]);

  const setTheme = useCallback((next: TPlatformTheme): void => {
    setThemeState(next);
    PlatformTheme.write(next);
  }, []);

  const toggleTheme = useCallback((): void => {
    setThemeState((current) => {
      const next: TPlatformTheme = current === 'dark' ? 'light' : 'dark';
      PlatformTheme.write(next);
      return next;
    });
  }, []);

  return { theme, setTheme, toggleTheme };
}
