export interface IScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface IScreenshotViewport {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
}

export interface IScreenshotRequest {
  readonly url: string;
  readonly viewport: IScreenshotViewport;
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

export interface IScreenshotDimensions {
  readonly width: number;
  readonly height: number;
}

export interface IShot {
  readonly bytes: ArrayBuffer;
  readonly type: 'image/jpeg';
  /** Short human-readable description of what the screenshot shows. */
  readonly caption: string;
}

export interface IPhotographOptions {
  readonly url: string;
  readonly device?: TDevice;
  readonly screen?: number;
}

export type TPhotographArgs = readonly [
  browser: IPagePhotographer | IBrowserBinding,
  url: string,
  device?: TDevice,
  screen?: number,
];

/**
 * Longest side a picture may have: a model shown many pictures at once refuses one past 2,000
 * pixels — a long page shrunk whole is cut to its first screens instead.
 */
export const PICTURE_SIDE_MAX = 1990;
