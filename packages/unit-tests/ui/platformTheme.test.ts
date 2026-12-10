import { describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_THEME_COOKIE,
  PLATFORM_THEME_DEFAULT,
  PLATFORM_THEME_STORAGE_KEY,
  PlatformTheme,
} from '../../ui/src/theme';

describe('PlatformTheme (NovaContour)', () => {
  it('defaults to dark and validates known theme values', () => {
    expect(PLATFORM_THEME_DEFAULT).toBe('dark');
    expect(PlatformTheme.parse('dark')).toBe('dark');
    expect(PlatformTheme.parse('light')).toBe('light');
    expect(PlatformTheme.parse('sepia')).toBeNull();
    expect(PlatformTheme.parse(undefined)).toBeNull();
  });

  it('derives parent cookie domain only for Mosetta environments', () => {
    expect(PlatformTheme.cookieDomainFor('platform.mosetta.org')).toBe('.mosetta.org');
    expect(PlatformTheme.cookieDomainFor('mosetta.dev')).toBe('.mosetta.dev');
    expect(PlatformTheme.cookieDomainFor('docs.mosetta.dev')).toBe('.mosetta.dev');
    expect(PlatformTheme.cookieDomainFor('site.mosetta.link')).toBe('.mosetta.link');
    expect(PlatformTheme.cookieDomainFor('localhost')).toBeNull();
    expect(PlatformTheme.cookieDomainFor('127.0.0.1')).toBeNull();
    expect(PlatformTheme.cookieDomainFor('notmosetta.org')).toBeNull();
    expect(PlatformTheme.cookieDomainFor('example.com')).toBeNull();
  });

  it('builds parent-domain Secure cookie on Mosetta HTTPS hosts and host-only cookie on localhost', () => {
    const prodCookie = PlatformTheme.buildCookieString('light', 'platform.mosetta.dev', true);
    expect(prodCookie).toContain(`${PLATFORM_THEME_COOKIE}=light`);
    expect(prodCookie).toContain('Domain=.mosetta.dev');
    expect(prodCookie).toContain('SameSite=Lax');
    expect(prodCookie).toContain('Secure');

    const localCookie = PlatformTheme.buildCookieString('dark', 'localhost', false);
    expect(localCookie).toContain(`${PLATFORM_THEME_COOKIE}=dark`);
    expect(localCookie).not.toContain('Domain=');
    expect(localCookie).not.toContain('Secure');
  });

  it('reads theme from cookie header safely', () => {
    expect(PlatformTheme.readCookie(`foo=bar; ${PLATFORM_THEME_COOKIE}=light; x=1`)).toBe('light');
    expect(PlatformTheme.readCookie(`${PLATFORM_THEME_COOKIE}=dark`)).toBe('dark');
    expect(PlatformTheme.readCookie(`${PLATFORM_THEME_COOKIE}=broken`)).toBeNull();
    expect(PlatformTheme.readCookie('')).toBeNull();
  });

  it('falls back to dark cleanly when document.cookie and localStorage throw', () => {
    const origWindow = globalThis.window;
    const origDoc = globalThis.document;
    try {
      const brokenStorage = {
        getItem: vi.fn(() => {
          throw new Error('storage blocked');
        }),
        setItem: vi.fn(() => {
          throw new Error('storage blocked');
        }),
      };
      const fakeDoc: Record<string, unknown> = {
        documentElement: { dataset: {}, style: {} },
      };
      Object.defineProperty(fakeDoc, 'cookie', {
        get() {
          throw new Error('cookies disabled');
        },
        set() {
          throw new Error('cookies disabled');
        },
      });
      Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
      Object.defineProperty(globalThis, 'window', {
        value: {
          localStorage: brokenStorage,
          location: { hostname: 'localhost', protocol: 'http:' },
          dispatchEvent: vi.fn(),
        },
        configurable: true,
      });

      expect(PlatformTheme.resolve()).toBe('dark');
      expect(() => PlatformTheme.write('light')).not.toThrow();
      expect((fakeDoc.documentElement as { dataset: Record<string, string> }).dataset.theme).toBe('light');
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
    }
  });

  it('generates anti-FOUC bootstrap script referencing shared cookie and storage keys', () => {
    const script = PlatformTheme.bootstrapScript();
    expect(script).toContain(PLATFORM_THEME_COOKIE);
    expect(script).toContain(PLATFORM_THEME_STORAGE_KEY);
    expect(script).toContain('dataset.theme');

    const siteScript = PlatformTheme.bootstrapScript({ scope: 'site', storageKey: 'mosetta.site.docs.theme' });
    expect(siteScript).not.toContain(PLATFORM_THEME_COOKIE);
    expect(siteScript).toContain('mosetta.site.docs.theme');
  });

  it('keeps platform and site scopes isolated so writing one never mutates the other', () => {
    const origWindow = globalThis.window;
    const origDoc = globalThis.document;
    try {
      const store = new Map<string, string>();
      let cookieStr = '';
      const fakeDoc: Record<string, unknown> = {
        documentElement: { dataset: {}, style: {} },
      };
      Object.defineProperty(fakeDoc, 'cookie', {
        get: () => cookieStr,
        set: (v: string) => {
          cookieStr = v;
        },
      });
      const listeners = new Map<string, Set<(e: unknown) => void>>();
      const fakeWin = {
        self: null as unknown,
        top: null as unknown,
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
        },
        location: { hostname: 'docs.mosetta.dev', protocol: 'https:' },
        addEventListener: (t: string, fn: (e: unknown) => void) => {
          const set = listeners.get(t) ?? new Set();
          set.add(fn);
          listeners.set(t, set);
        },
        removeEventListener: (t: string, fn: (e: unknown) => void) => {
          listeners.get(t)?.delete(fn);
        },
      };
      fakeWin.self = fakeWin;
      fakeWin.top = fakeWin;
      Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });

      const platformSeen: string[] = [];
      const siteSeen: string[] = [];
      const unsubPlatform = PlatformTheme.subscribe((t) => platformSeen.push(t));
      const unsubSite = PlatformTheme.subscribe((t) => siteSeen.push(t), { scope: 'site', storageKey: 'mosetta.site.docs.theme' });

      PlatformTheme.write('light');
      expect(cookieStr).toContain(`${PLATFORM_THEME_COOKIE}=light`);
      expect(store.get(PLATFORM_THEME_STORAGE_KEY)).toBe('light');
      expect(store.has('mosetta.site.docs.theme')).toBe(false);
      expect(platformSeen).toEqual(['light']);
      expect(siteSeen).toEqual([]);
      expect(PlatformTheme.resolve({ scope: 'site', storageKey: 'mosetta.site.docs.theme', defaultTheme: 'dark' })).toBe('dark');

      cookieStr = '';
      PlatformTheme.write('light', { scope: 'site', storageKey: 'mosetta.site.docs.theme' });
      expect(cookieStr).toBe('');
      expect(store.get('mosetta.site.docs.theme')).toBe('light');
      expect(siteSeen).toEqual(['light']);
      expect(platformSeen).toEqual(['light']);

      // Detect embedded iframe context when window.self !== window.top
      fakeWin.top = {};
      expect(PlatformTheme.isEmbeddedFrame()).toBe(true);

      unsubPlatform();
      unsubSite();
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
    }
  });
});
