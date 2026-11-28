import { Errors } from '@mosetta/core';
import { ScreenshotError } from '../errors';
import type {
  IBrowserBinding,
  ICloudflareBrowserRest,
  IHttpBrowserOptions,
  IPagePhotographer,
  IScreenshotRequest,
} from './screenshotTypes';

const CF_API = 'https://api.cloudflare.com/client/v4/accounts';

/** Shared payload building and HTTP response validation for screenshot transports. */
export class ScreenshotTransport {
  static buildPayload(request: IScreenshotRequest): Record<string, unknown> {
    const screenshotOptions: Record<string, unknown> = { type: 'jpeg', quality: request.quality };
    if (request.fullPage !== undefined) screenshotOptions.fullPage = request.fullPage;
    if (request.captureBeyondViewport !== undefined) screenshotOptions.captureBeyondViewport = request.captureBeyondViewport;
    if (request.clip !== undefined) screenshotOptions.clip = request.clip;
    return {
      url: request.url,
      viewport: { ...request.viewport },
      gotoOptions: { waitUntil: 'networkidle2', timeout: request.loadMs },
      bestAttempt: true,
      screenshotOptions,
    };
  }

  static async readResponse(res: Response, url: string): Promise<ArrayBuffer> {
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.ok || !contentType.startsWith('image/')) {
      const snippet = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
      throw ScreenshotError.httpFailed(url, res.status, snippet);
    }
    return res.arrayBuffer();
  }
}

/** Adapts an `IBrowserBinding` (e.g. Cloudflare Browser Rendering) to `IPagePhotographer`. */
export class BrowserBindingPhotographer implements IPagePhotographer {
  constructor(private readonly browser: IBrowserBinding) {}

  async captureJpeg(request: IScreenshotRequest): Promise<ArrayBuffer> {
    let res: Response;
    try {
      res = await this.browser.quickAction('screenshot', ScreenshotTransport.buildPayload(request));
    } catch (caught) {
      throw ScreenshotError.openFailed(request.url, Errors.toError(caught));
    }
    return ScreenshotTransport.readResponse(res, request.url);
  }
}

/** Pure-fetch adapter for Cloudflare Browser Rendering REST API (`IBrowserBinding` shape). */
export class CloudflareBrowserRestAdapter implements IBrowserBinding {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly rest: ICloudflareBrowserRest) {
    this.fetchImpl = rest.fetchImpl ?? fetch;
  }

  quickAction(action: 'screenshot', options: Record<string, unknown>): Promise<Response> {
    const endpoint = `${CF_API}/${encodeURIComponent(this.rest.accountId)}/browser-rendering/${action}`;
    return this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.rest.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(options),
    });
  }
}

/**
 * Pure-fetch HTTP screenshot photographer compatible with Browserless `/screenshot` and
 * lightweight Playwright HTTP sidecars.
 */
export class HttpBrowserPhotographer implements IPagePhotographer {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: IHttpBrowserOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async captureJpeg(request: IScreenshotRequest): Promise<ArrayBuffer> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;

    let res: Response;
    try {
      res = await this.fetchImpl(this.options.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(ScreenshotTransport.buildPayload(request)),
      });
    } catch (caught) {
      throw ScreenshotError.openFailed(request.url, Errors.toError(caught));
    }
    return ScreenshotTransport.readResponse(res, request.url);
  }
}

/** Resolves an `IPagePhotographer` from runtime settings in deterministic priority order. */
export class ScreenshotProviderResolver {
  static async fromSettings(
    setting: (name: string) => Promise<string | null>,
    fetchImpl?: typeof fetch,
  ): Promise<IPagePhotographer | null> {
    const endpoint = await ScreenshotProviderResolver.readSetting(setting, 'SCREENSHOT_SERVICE_URL');
    if (endpoint) {
      const token = await ScreenshotProviderResolver.readSetting(setting, 'SCREENSHOT_SERVICE_TOKEN');
      return new HttpBrowserPhotographer({
        endpoint,
        ...(token ? { token } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }

    const [cfToken, cfAccountId] = await Promise.all([
      ScreenshotProviderResolver.readSetting(setting, 'CLOUDFLARE_API_TOKEN'),
      ScreenshotProviderResolver.readSetting(setting, 'CLOUDFLARE_ACCOUNT_ID'),
    ]);
    if (cfToken && cfAccountId) {
      return new BrowserBindingPhotographer(new CloudflareBrowserRestAdapter({
        accountId: cfAccountId,
        token: cfToken,
        ...(fetchImpl ? { fetchImpl } : {}),
      }));
    }

    return null;
  }

  private static async readSetting(
    setting: (name: string) => Promise<string | null>,
    name: string,
  ): Promise<string | null> {
    const value = (await setting(name))?.trim();
    return value ? value : null;
  }
}

/** @deprecated Use `new BrowserBindingPhotographer(browser)` instead. */
export function browserBindingPhotographer(browser: IBrowserBinding): IPagePhotographer {
  return new BrowserBindingPhotographer(browser);
}

/** @deprecated Use `new CloudflareBrowserRestAdapter(rest)` instead. */
export function browserOverRest(rest: ICloudflareBrowserRest): IBrowserBinding {
  return new CloudflareBrowserRestAdapter(rest);
}

/** @deprecated Use `new BrowserBindingPhotographer(new CloudflareBrowserRestAdapter(rest))` instead. */
export function cloudflareBrowserPhotographer(rest: ICloudflareBrowserRest): IPagePhotographer {
  return new BrowserBindingPhotographer(new CloudflareBrowserRestAdapter(rest));
}

/** @deprecated Use `new HttpBrowserPhotographer(options)` instead. */
export function httpBrowserPhotographer(options: IHttpBrowserOptions): IPagePhotographer {
  return new HttpBrowserPhotographer(options);
}

/** @deprecated Use `ScreenshotProviderResolver.fromSettings(setting, fetchImpl)` instead. */
export function photographerOfSettings(
  setting: (name: string) => Promise<string | null>,
  fetchImpl?: typeof fetch,
): Promise<IPagePhotographer | null> {
  return ScreenshotProviderResolver.fromSettings(setting, fetchImpl);
}
