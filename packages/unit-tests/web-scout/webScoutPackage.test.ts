import { describe, expect, it } from 'vitest';
import {
  ScreenshotError,
  httpBrowserPhotographer,
  photograph,
  photographerOfSettings,
  readablePage,
  scoutSite,
} from '../../web-scout/src/web-scout';
import type { IPagePhotographer, IScreenshotRequest } from '../../web-scout/src/web-scout';

// Minimal JPEG SOF0 header declaring 320x240 pixels
function makeJpeg(width: number, height: number): ArrayBuffer {
  const bytes = new Uint8Array(11);
  bytes[0] = 0xff; bytes[1] = 0xd8;
  bytes[2] = 0xff; bytes[3] = 0xc0;
  bytes[4] = 0x00; bytes[5] = 0x09;
  bytes[6] = 8;
  bytes[7] = (height >> 8) & 0xff; bytes[8] = height & 0xff;
  bytes[9] = (width >> 8) & 0xff; bytes[10] = width & 0xff;
  return bytes.buffer;
}

const urlOf = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
const jsonBodyOf = (init?: RequestInit): Record<string, unknown> => JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
const settingsFrom = (values: Record<string, string | null | undefined>) => (name: string): Promise<string | null> => Promise.resolve(values[name] ?? null);

describe('@mosetta/web-scout standalone package (no Cloudflare)', () => {
  it('scouts a site and extracts readable markdown without Cloudflare or DOM', async () => {
    const html = `<!doctype html><html lang="en"><head>
      <title>Acme Studio</title>
      <meta name="description" content="Design studio">
      <meta name="generator" content="Astro 5">
      <style>body { font-family: "Inter", sans-serif; color: #123456; }</style>
    </head><body><article><h1>Hello</h1><p>Welcome to <a href="/about">Acme</a>.</p></article></body></html>`;
    const facts = await scoutSite('acme.example', (input) => {
      const url = urlOf(input);
      if (url.endsWith('/sitemap.xml')) return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(new Response(html, { headers: { 'content-type': 'text/html', 'x-vercel-id': 'abc' } }));
    });
    expect(facts.title).toBe('Acme Studio');
    expect(facts.platform).toBe('Astro');
    expect(facts.host).toBe('Vercel');
    expect(facts.fonts).toEqual(['Inter']);
    expect(facts.colors).toContain('#123456');

    const page = readablePage(html, 'https://acme.example/');
    expect(page.title).toBe('Acme Studio');
    expect(page.text).toContain('# Hello');
    expect(page.text).toContain('[Acme](https://acme.example/about)');
  });

  it('photographs pages via the provider-neutral IPagePhotographer port (no Cloudflare binding)', async () => {
    const calls: IScreenshotRequest[] = [];
    const photographer: IPagePhotographer = {
      captureJpeg: (req) => {
        calls.push(req);
        return Promise.resolve(makeJpeg(1280, 800));
      },
    };
    const shots = await photograph(photographer, 'https://acme.example/', 'desktop');
    expect(shots).toHaveLength(2);
    expect(calls[0].viewport).toEqual({ width: 1280, height: 800, deviceScaleFactor: 1 });
    expect(calls[1].fullPage).toBe(true);

    const empty: IPagePhotographer = { captureJpeg: () => Promise.resolve(new ArrayBuffer(0)) };
    await expect(photograph(empty, 'https://acme.example/', 'mobile')).rejects.toBeInstanceOf(ScreenshotError);
  });

  it('photographs pages via httpBrowserPhotographer with Browserless/Playwright HTTP payload and validates responses', async () => {
    const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const photographer = httpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      token: 'secret-tok',
      fetchImpl: (input, init) => {
        seen.push({
          url: urlOf(input),
          headers: new Headers(init?.headers),
          body: jsonBodyOf(init),
        });
        return Promise.resolve(new Response(makeJpeg(1280, 800), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }));
      },
    });

    const bytes = await photographer.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      captureBeyondViewport: true,
      clip: { x: 0, y: 800, width: 1280, height: 800 },
      loadMs: 25_000,
    });
    expect(bytes.byteLength).toBe(11);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://browser.local:3005/screenshot');
    expect(seen[0].headers.get('content-type')).toBe('application/json');
    expect(seen[0].headers.get('authorization')).toBe('Bearer secret-tok');
    expect(seen[0].body).toEqual({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      gotoOptions: { waitUntil: 'networkidle2', timeout: 25_000 },
      bestAttempt: true,
      screenshotOptions: {
        type: 'jpeg',
        quality: 70,
        captureBeyondViewport: true,
        clip: { x: 0, y: 800, width: 1280, height: 800 },
      },
    });

    // Without token: omits authorization header
    const noToken = httpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: (_input, init) => {
        expect(new Headers(init?.headers).get('authorization')).toBeNull();
        return Promise.resolve(new Response(makeJpeg(640, 480), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }));
      },
    });
    await expect(noToken.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 640, height: 480, deviceScaleFactor: 1 },
      quality: 60,
      fullPage: true,
      loadMs: 15_000,
    })).resolves.toBeInstanceOf(ArrayBuffer);

    // Non-OK status -> ScreenshotError with status and message snippet
    const httpErr = httpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: () => Promise.resolve(new Response('browser crashed', { status: 502 })),
    });
    await expect(httpErr.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 15_000,
    })).rejects.toThrow('502 browser crashed');

    // Non-image content-type -> ScreenshotError
    const badType = httpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: () => Promise.resolve(Response.json({ error: 'bad request' })),
    });
    await expect(badType.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 15_000,
    })).rejects.toBeInstanceOf(ScreenshotError);

    // Network failure -> ScreenshotError
    const netErr = httpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: () => Promise.reject(new Error('connection refused')),
    });
    await expect(netErr.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 15_000,
    })).rejects.toThrow('connection refused');
  });

  it('resolves photographerOfSettings in priority order: SCREENSHOT_SERVICE_URL > Cloudflare > null', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      calls.push({ url: urlOf(input), auth: new Headers(init?.headers).get('authorization') });
      return Promise.resolve(new Response(makeJpeg(1280, 800), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      }));
    };
    const req: IScreenshotRequest = {
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 15_000,
    };

    const custom = await photographerOfSettings(settingsFrom({
      SCREENSHOT_SERVICE_URL: 'http://playwright.internal/screenshot',
      SCREENSHOT_SERVICE_TOKEN: 'pw-tok',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    expect(custom).not.toBeNull();
    await custom!.captureJpeg(req);
    expect(calls.at(-1)).toEqual({ url: 'http://playwright.internal/screenshot', auth: 'Bearer pw-tok' });

    const cf = await photographerOfSettings(settingsFrom({
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    expect(cf).not.toBeNull();
    await cf!.captureJpeg(req);
    expect(calls.at(-1)).toEqual({
      url: 'https://api.cloudflare.com/client/v4/accounts/cf-acc/browser-rendering/screenshot',
      auth: 'Bearer cf-tok',
    });

    expect(await photographerOfSettings(settingsFrom({ CLOUDFLARE_API_TOKEN: 'only-token' }), fetchImpl)).toBeNull();
    expect(await photographerOfSettings(settingsFrom({}), fetchImpl)).toBeNull();
  });
});
