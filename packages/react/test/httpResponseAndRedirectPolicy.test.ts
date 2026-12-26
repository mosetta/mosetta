import fs from 'node:fs';
import path from 'node:path';
import { createElement, Suspense, type FC } from 'react';
import { renderToReadableStream } from 'react-dom/server.edge';
import { describe, expect, it, vi } from 'vitest';
import { RedirectPolicy } from '../../core/src/redirectPolicy';
import { DiContainer } from '../../di/src/di';
import {
  BrowserHttpResponseControl,
  createAppContainer,
  HTTP_RESPONSE_TOKEN,
  NullHttpResponseControl,
  SsrHttpResponseControl,
} from '../../runtime/src/client/client';
import type { IRouter } from '../../runtime/src/client/routerContract';
import { useHttpResponse } from '../src/hooks/useHttpResponse';
import { DefaultRootComponent } from '../src/components/DefaultRootComponent';
import { renderLiveDocument, renderShellDocument } from '../../server/src/ssr/shellHtml';
import { HeadChannel } from '../../server/src/ssr/headChannel';
import { guardSiteRedirectResponse } from '../../server/src/factory/cachePolicy';
import type { IShellRequest, ISiteLineEnv, ISsrBinding } from '../../server/src/ssr/types';
import type { ITelemetryEvent } from '../../telemetry-core/src/telemetryCore';
import { DEGRADED_HEADER } from '../../router/src/core/core';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (/\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('PM-0135 grep-invariant: zero /workbench route hardcodes in server and host-platform', () => {
  it('contains zero isWorkbenchPath, WORKBENCH_EDITOR_SLOTS, or DEFAULT_EDIT_PAGES in packages/server/src and packages/host-platform/src', () => {
    const files = [
      ...collectTsFiles(path.join(REPO_ROOT, 'packages/server/src')),
      ...collectTsFiles(path.join(REPO_ROOT, 'packages/host-platform/src')),
    ];
    const forbiddenSymbols = /\b(?:isWorkbenchPath|WORKBENCH_EDITOR_SLOTS|DEFAULT_EDIT_PAGES)\b/;
    const hits: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenSymbols.test(content)) hits.push(path.relative(REPO_ROOT, file));
    }
    expect(hits).toEqual([]);
  });

  it('contains zero /workbench route hardcodes across server/src and host-platform routing/gate/wiring/authorities', () => {
    const scopedFiles = [
      ...collectTsFiles(path.join(REPO_ROOT, 'packages/server/src')),
      ...collectTsFiles(path.join(REPO_ROOT, 'packages/host-platform/src/host')),
      ...collectTsFiles(path.join(REPO_ROOT, 'packages/host-platform/src/wiring')),
      ...collectTsFiles(path.join(REPO_ROOT, 'packages/host-platform/src/authorities')),
      path.join(REPO_ROOT, 'packages/host-platform/src/platform/frontDoor.ts'),
      path.join(REPO_ROOT, 'packages/host-platform/src/platform/projectMcpHttp.ts'),
    ];
    const routeLiteralRe = /['"`]\/workbench(?:\/[^'"`]*)?['"`]|pathname\s*===\s*['"]\/workbench['"]|startsWith\(['"]\/workbench\//;
    const hits: string[] = [];
    for (const file of scopedFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (routeLiteralRe.test(content)) hits.push(path.relative(REPO_ROOT, file));
    }
    expect(hits).toEqual([]);
  });
});

describe('RedirectPolicy security sanitizer and allowedRedirectOrigins', () => {
  const baseCtx = {
    requestOrigin: 'https://shop.example.com',
    canonicalOrigin: 'https://acme.mosetta.dev',
    authOrigin: 'https://auth.mosetta.dev',
    allowedOrigins: ['https://login.mycompany.com', 'https://*.clerk.accounts.dev', 'https://*.example.com'],
    allowLocalhost: false,
  };

  it('blocks dangerous schemes, protocol-relative URLs, control chars, credentials, and unknown external origins (fail-closed)', () => {
    const blockedCases = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '//evil.com/phish',
      '/\\evil.com/phish',
      '\\evil.com',
      '/ok\r\nSet-Cookie: a=1',
      'https://acme.mosetta.dev/ok\nX-Evil: 1',
      'https://user:pass@acme.mosetta.dev/workbench',
      'https://evil.example/login',
      'https://clerk.accounts.dev/sign-in',
      'http://app.clerk.accounts.dev/sign-in',
      'http://localhost:3000/cb',
      '',
      '   ',
      'not a valid url',
    ];
    for (const target of blockedCases) {
      expect(RedirectPolicy.evaluate(target, baseCtx), `should block ${JSON.stringify(target)}`).toMatchObject({ allowed: false });
    }
  });

  it('allows relative paths, same-origin, authOrigin, canonicalOrigin, dev localhost, exact and wildcard allowedRedirectOrigins', () => {
    const allowedCases = [
      { target: '/__mosetta__/identity/start?return=%2Fworkbench', sameOrigin: true },
      { target: '/login', sameOrigin: true },
      { target: 'https://shop.example.com/dashboard?tab=1', sameOrigin: true },
      { target: 'https://acme.mosetta.dev/workbench/pages?x=1', sameOrigin: false },
      { target: 'https://auth.mosetta.dev/authorize?client_id=123', sameOrigin: false },
      { target: 'https://login.mycompany.com/sso/callback', sameOrigin: false },
      { target: 'https://bright-fox-12.clerk.accounts.dev/sign-in', sameOrigin: false },
      { target: 'https://sub.example.com/checkout', sameOrigin: false },
    ];
    for (const { target, sameOrigin } of allowedCases) {
      expect(RedirectPolicy.evaluate(target, baseCtx), `should allow ${target}`).toMatchObject({
        allowed: true,
        sameOrigin,
      });
    }
    expect(RedirectPolicy.evaluate('http://localhost:4123/cb', { ...baseCtx, allowLocalhost: true })).toMatchObject({ allowed: true });
    expect(RedirectPolicy.evaluate('http://127.0.0.1:4123/cb', { ...baseCtx, allowLocalhost: true })).toMatchObject({ allowed: true });
  });

  it('validates and normalizes allowedRedirectOrigins rules strictly', () => {
    expect(RedirectPolicy.normalizeAllowedOrigins([
      'HTTPS://Login.MyCompany.com',
      'https://*.clerk.accounts.dev',
      'https://login.mycompany.com',
    ])).toEqual(['https://*.clerk.accounts.dev', 'https://login.mycompany.com']);

    for (const bad of [
      'http://login.mycompany.com',
      'https://*',
      'https://*.com',
      'https://*.example.com:99999',
      'https://*.example.com:abc',
      'https://foo.*.example.com',
      'https://login.mycompany.com/path',
      'https://login.mycompany.com/',
      'https://user@login.mycompany.com',
      'https://[invalid',
      'javascript:alert(1)',
      'https://login.mycompany.com\r\n',
      123 as unknown as string,
    ]) {
      expect(RedirectPolicy.normalizeAllowedOriginRule(bad), `should reject rule ${JSON.stringify(bad)}`).toBeNull();
    }

    expect(RedirectPolicy.normalizeAllowedOriginRule('https://*.example.com:443')).toBe('https://*.example.com');
    expect(RedirectPolicy.normalizeAllowedOriginRule('https://*.example.com:8443')).toBe('https://*.example.com:8443');
    expect(RedirectPolicy.normalizeAllowedOrigins(['https://valid.example.com', 'http://bad.example.com'])).toBeNull();
    expect(RedirectPolicy.normalizeStatus(301)).toBe(301);
    expect(RedirectPolicy.normalizeStatus(200)).toBe(302);
    expect(RedirectPolicy.isLocalhostOrigin('ftp://localhost')).toBe(false);
    expect(RedirectPolicy.isLocalhostOrigin('not-a-url')).toBe(false);
    expect(RedirectPolicy.matchesAllowedOriginRule('not-a-url', 'https://*.example.com')).toBe(false);
    expect(RedirectPolicy.matchesAllowedOriginRule('https://sub.example.com:8443', 'https://*.example.com:8443')).toBe(true);
    expect(RedirectPolicy.matchesAllowedOriginRule('https://sub.example.com:9443', 'https://*.example.com:8443')).toBe(false);
    expect(RedirectPolicy.matchesAllowedOriginRule('https://sub.example.com', 'invalid-rule')).toBe(false);
    expect(RedirectPolicy.evaluate('/relative', { requestOrigin: 'not-an-origin' })).toMatchObject({ allowed: false, reason: 'INVALID_REQUEST_ORIGIN' });
    expect(RedirectPolicy.evaluate(null, baseCtx)).toMatchObject({ allowed: false, reason: 'INVALID_LOCATION' });
    expect(RedirectPolicy.evaluate('https://acme.mosetta.dev/' + 'a'.repeat(5000), baseCtx)).toMatchObject({ allowed: false, reason: 'INVALID_LOCATION' });
  });
});

describe('SSR useHttpResponse(): early abort on redirect(), setStatus(404), and blocked redirect guard', () => {
  const ssrBinding: ISsrBinding = {
    substitutions: {},
    async renderShell(request: IShellRequest): Promise<ReadableStream> {
      const Root = request.app?.Component as FC<{ moduleTreeNode: unknown; ssrChannel: unknown }> | undefined;
      const appEl = Root ? createElement(Root, { moduleTreeNode: request.envelope, ssrChannel: request.channel }) : null;
      const stream = await renderToReadableStream(
        createElement('html', null, createElement('head', null), createElement('body', null, createElement('div', { id: 'root' }, appEl))),
        {
          signal: request.signal,
          onError(error) {
            request.onError(error);
          },
        },
      );
      await stream.allReady;
      return stream;
    },
  };
  const emptyBoot = { loaderPath: '', entryLinks: [], preloadPaths: [], stylePaths: [], scriptEntries: 0 };

  function buildTree(tiles: Record<string, { Component: () => unknown }>, children: Array<{ id: string; reference: string }>) {
    const holder = {
      getModule(ref: string) {
        const mod = tiles[ref];
        return mod ? { reference: ref, module: mod } : { reference: ref, error: new Error(`missing ${ref}`) };
      },
    };
    const envelope = {
      id: 'root',
      reference: '@test/app@1.0.0/root',
      pattern: '/test',
      hostBase: 'https://cdn.test/',
      ssrRendered: true,
      catalog: {},
      children: children.map((c) => ({ ...c, children: [] })),
    };
    return { holder, envelope };
  }

  it('returns HTTP 404 HTML document when a tile calls useHttpResponse().setStatus(404)', async () => {
    function NotFoundTile() {
      const res = useHttpResponse();
      res.setStatus(404);
      return createElement('h1', null, 'Product not found');
    }

    const { holder, envelope } = buildTree(
      { '@test/app@1.0.0/notFound': { Component: NotFoundTile } },
      [{ id: 'nf-1', reference: '@test/app@1.0.0/notFound' }],
    );

    const response = await renderShellDocument(
      ssrBinding,
      new Request('https://acme.mosetta.dev/products/missing'),
      {
        holder,
        envelope,
        preview: false,
        boot: emptyBoot,
        app: { Component: DefaultRootComponent },
      },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get(DEGRADED_HEADER)).toBeNull();
    const html = await response.text();
    expect(html).toContain('Product not found');
  });

  it('aborts a 5-second slow Suspense sibling immediately (<100ms) on redirect(), returns 302 with Cache-Control: no-store, empty body, and no degraded header or ssr.error', async () => {
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let slowResolved = false;
    const slowPromise = new Promise<void>((resolve) => {
      slowTimer = setTimeout(() => {
        slowResolved = true;
        resolve();
      }, 5_000);
    });
    const telemetryEvents: ITelemetryEvent[] = [];

    function SlowSuspenseTile() {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
      throw slowPromise;
    }

    function RedirectingTile() {
      const res = useHttpResponse();
      res.redirect('/__mosetta__/identity/start?return=%2Fworkbench', 302);
      res.redirect('/should-not-win-second', 301);
      return null;
    }

    function SlowWrapper() {
      return createElement(Suspense, { fallback: createElement('span', null, 'loading') }, createElement(SlowSuspenseTile, null));
    }

    const { holder, envelope } = buildTree(
      {
        '@test/app@1.0.0/slow': { Component: SlowWrapper },
        '@test/app@1.0.0/gate': { Component: RedirectingTile },
      },
      [
        { id: 'slow-1', reference: '@test/app@1.0.0/slow' },
        { id: 'gate-1', reference: '@test/app@1.0.0/gate' },
      ],
    );

    const env: ISiteLineEnv = {
      REDIRECT_POLICY: {
        canonicalOrigin: 'https://acme.mosetta.dev',
        authOrigin: 'https://auth.mosetta.dev',
        allowedOrigins: [],
        authConfigured: true,
      },
      TELEMETRY: {
        emit(events) {
          telemetryEvents.push(...events);
        },
      },
    };

    const started = performance.now();
    try {
      const response = await renderShellDocument(
        ssrBinding,
        new Request('https://acme.mosetta.dev/workbench'),
        {
          holder,
          envelope,
          preview: false,
          boot: emptyBoot,
          app: { Component: DefaultRootComponent },
          env,
        },
      );
      const elapsedMs = performance.now() - started;

      expect(slowResolved).toBe(false);
      expect(elapsedMs).toBeLessThan(100);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/__mosetta__/identity/start?return=%2Fworkbench');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get(DEGRADED_HEADER)).toBeNull();
      expect(await response.text()).toBe('');
      expect(telemetryEvents.some((e) => e.name === 'ssr.error')).toBe(false);
    } finally {
      clearTimeout(slowTimer);
    }
  });

  it('blocks disallowed external redirect during SSR (fail-closed) and records ssr.redirect.blocked telemetry', async () => {
    const telemetryEvents: ITelemetryEvent[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    function PhishingTile() {
      const res = useHttpResponse();
      res.redirect('https://evil.example/steal-creds', 302);
      res.redirect('javascript:alert(1)', 302);
      res.redirect('//evil.example/proto', 302);
      return createElement('p', null, 'Safe fallback content');
    }

    const { holder, envelope } = buildTree(
      { '@test/app@1.0.0/phish': { Component: PhishingTile } },
      [{ id: 'p-1', reference: '@test/app@1.0.0/phish' }],
    );

    try {
      const response = await renderShellDocument(
        ssrBinding,
        new Request('https://acme.mosetta.dev/page'),
        {
          holder,
          envelope,
          preview: false,
          boot: emptyBoot,
          app: { Component: DefaultRootComponent },
          env: {
            REDIRECT_POLICY: {
              canonicalOrigin: 'https://acme.mosetta.dev',
              allowedOrigins: ['https://*.clerk.accounts.dev'],
            },
            TELEMETRY: {
              emit(events) {
                telemetryEvents.push(...events);
              },
            },
          },
        },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      expect(await response.text()).toContain('Safe fallback content');
      expect(telemetryEvents.filter((e) => e.name === 'ssr.redirect.blocked')).toHaveLength(3);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('allows redirect to a wildcard allowedRedirectOrigins match (https://*.clerk.accounts.dev)', async () => {
    function ClerkTile() {
      useHttpResponse().redirect('https://my-app.clerk.accounts.dev/sign-in?redirect=%2F', 307);
      return null;
    }

    const { holder, envelope } = buildTree(
      { '@test/app@1.0.0/clerk': { Component: ClerkTile } },
      [{ id: 'c-1', reference: '@test/app@1.0.0/clerk' }],
    );

    const response = await renderLiveDocument({
      binding: ssrBinding,
      request: new Request('https://acme.mosetta.dev/dashboard'),
      env: {
        REDIRECT_POLICY: {
          canonicalOrigin: 'https://acme.mosetta.dev',
          allowedOrigins: ['https://*.clerk.accounts.dev'],
        },
      },
      base: 'https://cdn.test/',
      tileHostBases: {},
      view: {
        doc: { ...envelope, ssr: true },
        catalog: { '@test/app@1.0.0/root:script': { id: '@test/app@1.0.0/root:script', path: 'root.js' } },
        graph: { '@test/app@1.0.0/root:component': [], '@test/app@1.0.0/clerk:component': [] },
      },
      languages: { defaultLanguage: 'en', languages: ['en'] },
      link: () => Promise.resolve({ holder, app: { Component: DefaultRootComponent } }),
    });

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://my-app.clerk.accounts.dev/sign-in?redirect=%2F');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  });

  it('enforces defense-in-depth site redirect validation at FactoryGate boundary', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const req = new Request('https://shop.example.com/page');
      const policy = {
        canonicalOrigin: 'https://acme.mosetta.dev',
        authOrigin: 'https://auth.mosetta.dev',
        allowedOrigins: ['https://*.clerk.accounts.dev'],
      };
      const blocked = guardSiteRedirectResponse(req, new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }), policy);
      expect(blocked.status).toBe(500);
      expect(blocked.headers.get('location')).toBeNull();

      const allowed = guardSiteRedirectResponse(req, new Response(null, { status: 302, headers: { location: 'https://tenant.clerk.accounts.dev/login' } }), policy);
      expect(allowed.status).toBe(302);
      expect(allowed.headers.get('location')).toBe('https://tenant.clerk.accounts.dev/login');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('HTTP_RESPONSE_TOKEN DI controls (Browser, SSR, Null/Preview)', () => {
  it('routes same-origin SPA redirects via router, host doors & allowed external origins via assign, and blocks unsafe URLs', () => {
    const assigned: string[] = [];
    const navigated: Array<{ href: string; replace?: boolean }> = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const router: IRouter = {
      active: true,
      attach: () => () => undefined,
      snapshot: () => ({ pending: false, href: '/' }),
      subscribe: () => () => undefined,
      back: () => undefined,
      navigate: (href, opts) => {
        navigated.push({ href, replace: opts?.replace });
        return Promise.resolve(true);
      },
    };
    const control = new BrowserHttpResponseControl(
      router,
      {
        canonicalOrigin: 'https://acme.mosetta.dev',
        authOrigin: 'https://auth.mosetta.dev',
        allowedOrigins: ['https://*.clerk.accounts.dev'],
      },
      {
        origin: 'https://shop.example.com',
        assign: (url) => assigned.push(url),
      },
    );

    try {
      control.redirect('/pricing');
      expect(navigated).toEqual([{ href: '/pricing', replace: true }]);

      control.redirect('/__mosetta__/identity/start?return=%2Fworkbench');
      expect(assigned).toEqual(['/__mosetta__/identity/start?return=%2Fworkbench']);

      control.redirect('https://acme.mosetta.dev/workbench');
      control.redirect('https://app.clerk.accounts.dev/sign-in');
      expect(assigned).toEqual([
        '/__mosetta__/identity/start?return=%2Fworkbench',
        'https://acme.mosetta.dev/workbench',
        'https://app.clerk.accounts.dev/sign-in',
      ]);

      control.redirect('javascript:alert(1)');
      control.redirect('//evil.com');
      control.redirect('https://evil.example/phish');
      expect(assigned).toHaveLength(3);

      control.setStatus(404);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('registers SsrHttpResponseControl in SSR container and NullHttpResponseControl in preview container', () => {
    const channel = new HeadChannel(1000);
    const ssrDi: DiContainer = createAppContainer({
      moduleTreeNode: { id: 'root', reference: '@test/app@1.0.0/root', children: [] },
      ssrChannel: {
        addToHead: channel.addToHead.bind(channel),
        beginAction: channel.beginAction.bind(channel),
        completeAction: channel.completeAction.bind(channel),
        redirect: channel.redirect.bind(channel),
        setStatus: channel.setStatus.bind(channel),
      },
    });
    const ssrControl = ssrDi.getByToken(HTTP_RESPONSE_TOKEN);
    expect(ssrControl).toBeInstanceOf(SsrHttpResponseControl);
    ssrControl.setStatus(410);
    expect(channel.statusCode).toBe(410);
    ssrControl.redirect('/gone', 301);
    expect(channel.redirectTarget).toEqual({ location: '/gone', status: 301 });

    const previewDi = createAppContainer({
      moduleTreeNode: { id: 'root', reference: '@test/app@1.0.0/root', children: [] },
      preview: { type: 'palette' },
    });
    const previewControl = previewDi.getByToken(HTTP_RESPONSE_TOKEN);
    expect(previewControl).toBeInstanceOf(NullHttpResponseControl);
    previewControl.redirect('/ignored');
    previewControl.setStatus(404);
  });
});
