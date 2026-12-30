import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  BrowserBindingPhotographer,
  CloudflareBrowserRestAdapter,
  HttpBrowserPhotographer,
  JpegInspector,
  PICTURE_SIDE_MAX,
  PageScreenshotService,
  ScreenshotError,
  ScreenshotProviderResolver,
} from '../src/web-scout';
import type { IBrowserBinding, IPagePhotographer, IScreenshotRequest } from '../src/web-scout';

function makeJpeg(width: number, height: number, marker = 0xc0): ArrayBuffer {
  const bytes = new Uint8Array(12);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = marker;
  bytes[4] = 0x00;
  bytes[5] = 0x0a;
  bytes[6] = 8;
  bytes[7] = (height >> 8) & 0xff;
  bytes[8] = height & 0xff;
  bytes[9] = (width >> 8) & 0xff;
  bytes[10] = width & 0xff;
  bytes[11] = 0x03;
  return bytes.buffer;
}

const urlOf = (input: RequestInfo | URL): string => (
  typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url
);

const jsonBodyOf = (init?: RequestInit): Record<string, unknown> => JSON.parse(
  typeof init?.body === 'string' ? init.body : '{}',
) as Record<string, unknown>;

const settingsFrom = (values: Record<string, string | null | undefined>) => (
  name: string,
): Promise<string | null> => Promise.resolve(values[name] ?? null);

describe('@mosetta/web-scout JpegInspector and screenshot providers', () => {
  it('measures baseline and progressive JPEG headers and returns null for non-JPEGs', () => {
    expect(JpegInspector.measure(makeJpeg(1280, 800, 0xc0))).toEqual({ width: 1280, height: 800 });
    expect(JpegInspector.measure(makeJpeg(640, 480, 0xc2))).toEqual({ width: 640, height: 480 });
    expect(JpegInspector.measure(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]).buffer)).toBeNull();
    expect(JpegInspector.measure(new Uint8Array([0xff, 0xd8]).buffer)).toBeNull();
  });

  it('captures screenshots through HttpBrowserPhotographer and validates responses', async () => {
    const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const photographer = new HttpBrowserPhotographer({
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
    expect(bytes.byteLength).toBe(12);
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

    const noToken = new HttpBrowserPhotographer({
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

    const httpErr = new HttpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: () => Promise.resolve(new Response('browser crashed', { status: 502 })),
    });
    await expect(httpErr.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 15_000,
    })).rejects.toThrow('502 browser crashed');

    const badType = new HttpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: () => Promise.resolve(Response.json({ error: 'bad request' })),
    });
    await expect(badType.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 15_000,
    })).rejects.toBeInstanceOf(ScreenshotError);

    const netCause = new Error('connection refused');
    const netErr = new HttpBrowserPhotographer({
      endpoint: 'http://browser.local:3005/screenshot',
      fetchImpl: () => Promise.reject(netCause),
    });
    try {
      await netErr.captureJpeg({
        url: 'https://acme.example/',
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        quality: 70,
        loadMs: 15_000,
      });
      expect.unreachable('expected ScreenshotError');
    } catch (caught) {
      expect(AppError.isAppError<ScreenshotError>(caught, 'SCREENSHOT_OPEN_FAILED')).toBe(true);
      expect((caught as ScreenshotError).parentError).toBe(netCause);
    }
  });

  it('adapts IBrowserBinding and CloudflareBrowserRestAdapter to IPagePhotographer', async () => {
    const rest = new CloudflareBrowserRestAdapter({
      accountId: 'acc/1',
      token: 'cf-secret',
      fetchImpl: (input, init) => {
        expect(urlOf(input)).toBe('https://api.cloudflare.com/client/v4/accounts/acc%2F1/browser-rendering/screenshot');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer cf-secret');
        return Promise.resolve(new Response(makeJpeg(1280, 800), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }));
      },
    });
    const photographer = new BrowserBindingPhotographer(rest);
    const bytes = await photographer.captureJpeg({
      url: 'https://acme.example/',
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      quality: 70,
      loadMs: 10_000,
    });
    expect(bytes.byteLength).toBe(12);

    const bindingCause = new Error('binding unavailable');
    const brokenBinding: IBrowserBinding = {
      quickAction: () => Promise.reject(bindingCause),
    };
    try {
      await new BrowserBindingPhotographer(brokenBinding).captureJpeg({
        url: 'https://acme.example/',
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
        quality: 70,
        loadMs: 10_000,
      });
      expect.unreachable('expected ScreenshotError');
    } catch (caught) {
      expect(AppError.isAppError<ScreenshotError>(caught, 'SCREENSHOT_OPEN_FAILED')).toBe(true);
      expect((caught as ScreenshotError).parentError).toBe(bindingCause);
    }
  });

  it('resolves ScreenshotProviderResolver in priority order: SCREENSHOT_SERVICE_URL > Cloudflare > null', async () => {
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

    const custom = await ScreenshotProviderResolver.fromSettings(settingsFrom({
      SCREENSHOT_SERVICE_URL: '  http://playwright.internal/screenshot  ',
      SCREENSHOT_SERVICE_TOKEN: 'pw-tok',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    expect(custom).not.toBeNull();
    await custom!.captureJpeg(req);
    expect(calls.at(-1)).toEqual({ url: 'http://playwright.internal/screenshot', auth: 'Bearer pw-tok' });

    const cf = await ScreenshotProviderResolver.fromSettings(settingsFrom({
      SCREENSHOT_SERVICE_URL: '   ',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    expect(cf).not.toBeNull();
    await cf!.captureJpeg(req);
    expect(calls.at(-1)).toEqual({
      url: 'https://api.cloudflare.com/client/v4/accounts/cf-acc/browser-rendering/screenshot',
      auth: 'Bearer cf-tok',
    });

    expect(await ScreenshotProviderResolver.fromSettings(settingsFrom({ CLOUDFLARE_API_TOKEN: 'only-token' }), fetchImpl)).toBeNull();
    expect(await ScreenshotProviderResolver.fromSettings(settingsFrom({}), fetchImpl)).toBeNull();
  });
});

describe('@mosetta/web-scout PageScreenshotService', () => {
  it('captures desktop first screen + overview, crops tall overviews, mobile single screen, scrolled screen, and firstScreen', async () => {
    const calls: IScreenshotRequest[] = [];
    const photographer: IPagePhotographer = {
      captureJpeg: (req) => {
        calls.push(req);
        if (req.fullPage) return Promise.resolve(makeJpeg(512, PICTURE_SIDE_MAX + 500));
        return Promise.resolve(makeJpeg(1280, 800));
      },
    };

    const service = new PageScreenshotService(photographer);
    const desktopShots = await service.photograph({ url: 'https://acme.example/', device: 'desktop' });
    expect(desktopShots).toHaveLength(2);
    expect(desktopShots[1].caption).toContain('screens of a longer page');
    expect(calls).toHaveLength(3);
    expect(calls[0].viewport).toEqual({ width: 1280, height: 800, deviceScaleFactor: 1 });
    expect(calls[1].fullPage).toBe(true);
    expect(calls[2].captureBeyondViewport).toBe(true);
    expect(calls[2].clip?.y).toBe(0);

    const mobileShots = await service.photograph({ url: 'https://acme.example/', device: 'mobile' });
    expect(mobileShots).toHaveLength(1);
    expect(calls.at(-1)?.viewport).toEqual({ width: 390, height: 844, deviceScaleFactor: 2 });

    const scrolledShots = await service.photograph({ url: 'https://acme.example/', device: 'desktop', screen: 3 });
    expect(scrolledShots).toHaveLength(1);
    expect(scrolledShots[0].caption).toContain('screen 3');
    expect(calls.at(-1)?.clip).toEqual({ x: 0, y: 1600, width: 1280, height: 800 });

    const preview = await service.firstScreen('https://acme.example/');
    expect(preview.caption).toContain('small');
    expect(calls.at(-1)?.viewport).toEqual({ width: 1280, height: 800, deviceScaleFactor: 0.5 });
  });

  it('rejects empty/oversized screenshots and wraps raw photographer errors with parentError', async () => {
    const empty: IPagePhotographer = { captureJpeg: () => Promise.resolve(new ArrayBuffer(0)) };
    await expect(new PageScreenshotService(empty).photograph({ url: 'https://acme.example/', device: 'mobile' })).rejects.toSatisfy(
      (err: unknown) => AppError.isAppError<ScreenshotError>(err, 'SCREENSHOT_EMPTY'),
    );

    const oversized: IPagePhotographer = { captureJpeg: () => Promise.resolve(new ArrayBuffer(12 * 1024 * 1024 + 1)) };
    await expect(new PageScreenshotService(oversized).firstScreen('https://acme.example/')).rejects.toSatisfy(
      (err: unknown) => AppError.isAppError<ScreenshotError>(err, 'SCREENSHOT_TOO_LARGE'),
    );

    const cause = new Error('webdriver died');
    const crashing: IPagePhotographer = { captureJpeg: () => Promise.reject(cause) };
    try {
      await new PageScreenshotService(crashing).firstScreen('https://acme.example/');
      expect.unreachable('expected ScreenshotError');
    } catch (caught) {
      expect(AppError.isAppError<ScreenshotError>(caught, 'SCREENSHOT_OPEN_FAILED')).toBe(true);
      expect((caught as ScreenshotError).parentError).toBe(cause);
    }
  });

  it('blocks loopback, RFC1918, metadata, CGNAT, internal Docker, credentialed, and non-HTTP URLs before invoking the photographer', async () => {
    let calls = 0;
    const spy: IPagePhotographer = {
      captureJpeg: () => {
        calls += 1;
        return Promise.resolve(makeJpeg(1280, 800));
      },
    };
    const service = new PageScreenshotService(spy);
    const blockedUrls = [
      'http://127.0.0.1:8080/internal-admin',
      'http://localhost:3000/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/secret',
      'http://100.64.0.1/cgnat',
      'http://172.16.0.5/internal',
      'http://192.168.1.1/router',
      'http://[::1]:8080/',
      'http://sqld:8080/',
      'http://sqld./',
      'http://metadata.google.internal/',
      'file:///etc/passwd',
      'https://user:pass@acme.example/',
    ];
    for (const url of blockedUrls) {
      for (const invoke of [() => service.photograph({ url, device: 'desktop' }), () => service.firstScreen(url)]) {
        try {
          await invoke();
          expect.unreachable(`expected ${url} to be blocked`);
        } catch (caught) {
          expect(caught).toBeInstanceOf(ScreenshotError);
          expect(AppError.isAppError<ScreenshotError>(caught, 'SCREENSHOT_BLOCKED_URL'), url).toBe(true);
          expect((caught as ScreenshotError).status).toBe(400);
          expect((caught as ScreenshotError).exposure).toBe('public');
        }
      }
    }
    expect(calls).toBe(0);
  });
});
