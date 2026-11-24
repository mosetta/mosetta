// HOW A PAGE LOOKS — for an assistant that reads a page's words but cannot see it: a real browser
// opens the page and photographs it behind the provider-neutral IPagePhotographer port.
// Two pictures by default: the first screen as a visitor sees it, and the whole page small —
// enough to judge the layout, the order of the parts, the colours (the words come better from the
// page's text). A closer look further down is a picture of that one screen.

export interface IScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface IScreenshotRequest {
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number; readonly deviceScaleFactor: number };
  readonly quality: number;
  readonly fullPage?: boolean;
  readonly captureBeyondViewport?: boolean;
  readonly clip?: IScreenshotClip;
  readonly loadMs: number;
}

/** Provider-neutral browser screenshot port (Playwright, Cloudflare Browser Rendering, etc.). */
export interface IPagePhotographer {
  captureJpeg(request: IScreenshotRequest): Promise<ArrayBuffer>;
}

/** Optional adapter shape for a Cloudflare Browser Rendering binding (`env.BROWSER`). */
export interface IBrowserBinding {
  quickAction(action: 'screenshot', options: Record<string, unknown>): Promise<Response>;
}

export interface ICloudflareBrowserRest {
  readonly accountId: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

export interface IHttpBrowserOptions {
  readonly endpoint: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

export type TDevice = 'desktop' | 'mobile';

interface IScreen {
  readonly width: number;
  readonly height: number;
  /** device pixels per CSS pixel of a screen's picture */
  readonly scale: number;
  /**
   * the scale of the whole page's picture — small: a model's pictures are cut to about 1,500
   * pixels on the long side anyway and refused past 8,000, and a browser's past 16,384
   */
  readonly overview: number | null;
}

const SCREENS: Record<TDevice, IScreen> = {
  desktop: { width: 1280, height: 800, scale: 1, overview: 0.4 },
  // a phone's page shrunk whole is a thread: its screens one by one tell more
  mobile: { width: 390, height: 844, scale: 2, overview: null },
};

const QUALITY = 70;
const OVERVIEW_QUALITY = 60;
/**
 * how long a page may take to go quiet (no more than two requests in flight) before it is
 * photographed as it is: a page that never goes quiet — chat widgets, analytics, long polling — is
 * no page that cannot be seen
 */
const LOAD_MS = 25_000;
/** … for the picture a person waits for: the first screen is there long before the page goes quiet */
const FIRST_SCREEN_LOAD_MS = 15_000;
/** a picture larger than this is no screenshot */
const PICTURE_MAX = 12 * 1024 * 1024;
/**
 * the longest side a picture may have: a model shown many pictures at once refuses one past 2,000
 * pixels — a long page shrunk whole is cut to its first screens instead
 */
export const PICTURE_SIDE_MAX = 1990;
/** how much of a long page the overview keeps, in screens */
const OVERVIEW_SCREENS = 6;

const CF_API = 'https://api.cloudflare.com/client/v4/accounts';

export interface IShot {
  readonly bytes: ArrayBuffer;
  readonly type: 'image/jpeg';
  /** what the picture is, in a few words */
  readonly caption: string;
}

export class ScreenshotError extends Error {}

/** a JPEG's size in pixels, read from its frame header — null when there is none */
export function jpegSize(bytes: ArrayBuffer): { width: number; height: number } | null {
  const view = new DataView(bytes);
  let at = 2;
  while (at + 9 < view.byteLength) {
    if (view.getUint8(at) !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    // the start of a frame (baseline, progressive, …) names the size; the others are skipped
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
    }
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}

function buildScreenshotPayload(request: IScreenshotRequest): Record<string, unknown> {
  const screenshotOptions: Record<string, unknown> = { type: 'jpeg', quality: request.quality };
  if (request.fullPage !== undefined) screenshotOptions.fullPage = request.fullPage;
  if (request.captureBeyondViewport !== undefined) screenshotOptions.captureBeyondViewport = request.captureBeyondViewport;
  if (request.clip !== undefined) screenshotOptions.clip = request.clip;
  return {
    url: request.url,
    viewport: { ...request.viewport },
    gotoOptions: { waitUntil: 'networkidle2', timeout: request.loadMs },
    // a page still busy when the time is up is photographed as it stands — without this the
    // browser answers with a timeout and no picture
    bestAttempt: true,
    screenshotOptions,
  };
}

async function readScreenshotResponse(res: Response, url: string): Promise<ArrayBuffer> {
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.startsWith('image/')) {
    const said = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw new ScreenshotError(`the browser could not photograph ${url}: ${res.status}${said ? ` ${said}` : ''}`);
  }
  return res.arrayBuffer();
}

/** Adapt an `IBrowserBinding` (e.g. Cloudflare Browser Rendering) to the provider-neutral `IPagePhotographer` port. */
export function browserBindingPhotographer(browser: IBrowserBinding): IPagePhotographer {
  return {
    captureJpeg: async (request) => {
      let res: Response;
      try {
        res = await browser.quickAction('screenshot', buildScreenshotPayload(request));
      } catch (e) {
        throw new ScreenshotError(`the browser could not open ${request.url}: ${(e as Error).message}`);
      }
      return readScreenshotResponse(res, request.url);
    },
  };
}

/** Optional pure-fetch adapter for Cloudflare Browser Rendering REST API (`IBrowserBinding` shape). */
export function browserOverRest(rest: ICloudflareBrowserRest): IBrowserBinding {
  const fetchImpl = rest.fetchImpl ?? fetch;
  return {
    quickAction: (action, options) => fetchImpl(`${CF_API}/${encodeURIComponent(rest.accountId)}/browser-rendering/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(options),
    }),
  };
}

/** Optional pure-fetch Cloudflare Browser Rendering photographer implementing `IPagePhotographer`. */
export function cloudflareBrowserPhotographer(rest: ICloudflareBrowserRest): IPagePhotographer {
  return browserBindingPhotographer(browserOverRest(rest));
}

/**
 * Pure-fetch HTTP screenshot photographer compatible with Browserless `/screenshot` and
 * lightweight Playwright HTTP sidecars.
 */
export function httpBrowserPhotographer(options: IHttpBrowserOptions): IPagePhotographer {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    captureJpeg: async (request) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (options.token) headers.authorization = `Bearer ${options.token}`;
      let res: Response;
      try {
        res = await fetchImpl(options.endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildScreenshotPayload(request)),
        });
      } catch (e) {
        throw new ScreenshotError(`the browser could not open ${request.url}: ${(e as Error).message}`);
      }
      return readScreenshotResponse(res, request.url);
    },
  };
}

async function readSetting(setting: (name: string) => Promise<string | null>, name: string): Promise<string | null> {
  const value = (await setting(name))?.trim();
  return value ? value : null;
}

/**
 * Resolve an `IPagePhotographer` from settings in deterministic priority order:
 * 1. `SCREENSHOT_SERVICE_URL` (+ optional `SCREENSHOT_SERVICE_TOKEN`)
 * 2. `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
 * 3. `null` when no screenshot provider is configured.
 */
export async function photographerOfSettings(
  setting: (name: string) => Promise<string | null>,
  fetchImpl?: typeof fetch,
): Promise<IPagePhotographer | null> {
  const endpoint = await readSetting(setting, 'SCREENSHOT_SERVICE_URL');
  if (endpoint) {
    const token = await readSetting(setting, 'SCREENSHOT_SERVICE_TOKEN');
    return httpBrowserPhotographer({
      endpoint,
      ...(token ? { token } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const [cfToken, cfAccountId] = await Promise.all([
    readSetting(setting, 'CLOUDFLARE_API_TOKEN'),
    readSetting(setting, 'CLOUDFLARE_ACCOUNT_ID'),
  ]);
  if (cfToken && cfAccountId) {
    return cloudflareBrowserPhotographer({
      accountId: cfAccountId,
      token: cfToken,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  return null;
}

function asPhotographer(target: IPagePhotographer | IBrowserBinding): IPagePhotographer {
  return 'captureJpeg' in target ? target : browserBindingPhotographer(target);
}

async function shoot(photographer: IPagePhotographer, request: IScreenshotRequest, caption: string): Promise<IShot> {
  let bytes: ArrayBuffer;
  try {
    bytes = await photographer.captureJpeg(request);
  } catch (e) {
    if (e instanceof ScreenshotError) throw e;
    throw new ScreenshotError(`the browser could not open ${request.url}: ${(e as Error).message}`);
  }
  if (!bytes.byteLength || bytes.byteLength > PICTURE_MAX) throw new ScreenshotError(`the picture of ${request.url} came ${bytes.byteLength ? 'too large' : 'empty'}`);
  return { bytes, type: 'image/jpeg', caption };
}

/**
 * The page at `url` as a browser shows it: its first screen and the whole page small — or, with
 * `screen`, that screen alone (2 is the one below the first), at full size.
 */
export async function photograph(browser: IPagePhotographer | IBrowserBinding, url: string, device: TDevice = 'desktop', screen = 1): Promise<IShot[]> {
  const photographer = asPhotographer(browser);
  const s = SCREENS[device];
  const viewport = { width: s.width, height: s.height, deviceScaleFactor: s.scale };
  const size = `${device}, ${s.width}×${s.height}`;
  if (screen > 1) {
    const top = (screen - 1) * s.height;
    return [await shoot(photographer, {
      url,
      viewport,
      quality: QUALITY,
      captureBeyondViewport: true,
      clip: { x: 0, y: top, width: s.width, height: s.height },
      loadMs: LOAD_MS,
    }, `screen ${screen} (${size}), from ${top} px down`)];
  }
  const first = shoot(photographer, { url, viewport, quality: QUALITY, loadMs: LOAD_MS }, `the first screen (${size})`);
  if (s.overview === null) return [await first];
  const scale = s.overview;
  const small = { ...viewport, deviceScaleFactor: scale };
  const whole = shoot(photographer, {
    url,
    viewport: small,
    quality: OVERVIEW_QUALITY,
    fullPage: true,
    loadMs: LOAD_MS,
  }, `the whole page, small (${s.width} px wide shown at ${Math.round(s.width * scale)})`)
    .then((shot) => {
      // a long page shrunk whole is too tall a picture: its first screens instead
      const measured = jpegSize(shot.bytes);
      if (!measured || measured.height <= PICTURE_SIDE_MAX) return shot;
      const height = Math.min(OVERVIEW_SCREENS * s.height, Math.floor(PICTURE_SIDE_MAX / scale));
      return shoot(photographer, {
        url,
        viewport: small,
        quality: OVERVIEW_QUALITY,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: s.width, height },
        loadMs: LOAD_MS,
      }, `the page from its top, ${Math.round(height / s.height)} screens of a longer page, small (${s.width} px wide shown at ${Math.round(s.width * scale)})`);
    });
  return Promise.all([first, whole]);
}

/** the first screen of a page, small — a picture to show a person, not to read from */
export async function firstScreen(browser: IPagePhotographer | IBrowserBinding, url: string): Promise<IShot> {
  const s = SCREENS.desktop;
  return shoot(asPhotographer(browser), {
    url,
    viewport: { width: s.width, height: s.height, deviceScaleFactor: 0.5 },
    quality: 60,
    loadMs: FIRST_SCREEN_LOAD_MS,
  }, `the first screen (desktop, ${s.width}×${s.height}, small)`);
}
