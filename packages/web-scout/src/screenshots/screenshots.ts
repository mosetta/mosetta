import { AppError, Errors } from '@mosetta/core';
import { ScreenshotError } from '../errors';
import { JpegInspector } from './jpegInspector';
import { BrowserBindingPhotographer } from './screenshotProviders';
import { PICTURE_SIDE_MAX } from './screenshotTypes';
import type {
  IBrowserBinding,
  IPagePhotographer,
  IPhotographOptions,
  IScreenshotRequest,
  IShot,
  TDevice,
  TPhotographArgs,
} from './screenshotTypes';

interface IScreenProfile {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly overview: number | null;
}

const QUALITY = 70;
const OVERVIEW_QUALITY = 60;
const LOAD_MS = 25_000;
const FIRST_SCREEN_LOAD_MS = 15_000;
const PICTURE_MAX = 12 * 1024 * 1024;
const OVERVIEW_SCREENS = 6;

const DESKTOP_SCREEN: IScreenProfile = { width: 1280, height: 800, scale: 1, overview: 0.4 };
const MOBILE_SCREEN: IScreenProfile = { width: 390, height: 844, scale: 2, overview: null };

function screenProfileFor(device: TDevice): IScreenProfile {
  switch (device) {
    case 'desktop':
      return DESKTOP_SCREEN;
    case 'mobile':
      return MOBILE_SCREEN;
    default:
      return Errors.assertNever(device, 'screenshot device');
  }
}

/**
 * Orchestrates above-the-fold, overview, and scrolled screen captures through any
 * provider-neutral `IPagePhotographer` or `IBrowserBinding`.
 */
export class PageScreenshotService {
  private readonly photographer: IPagePhotographer;

  constructor(browser: IPagePhotographer | IBrowserBinding) {
    this.photographer = 'captureJpeg' in browser
      ? browser
      : new BrowserBindingPhotographer(browser);
  }

  /**
   * Captures the first screen and scaled full-page overview (desktop), or a single scrolled screen
   * when `screen > 1`.
   */
  async photograph(options: IPhotographOptions): Promise<IShot[]> {
    const device = options.device ?? 'desktop';
    const screen = options.screen ?? 1;
    const profile = screenProfileFor(device);
    const viewport = { width: profile.width, height: profile.height, deviceScaleFactor: profile.scale };
    const size = `${device}, ${profile.width}×${profile.height}`;

    if (screen > 1) {
      const top = (screen - 1) * profile.height;
      const shot = await this.shoot({
        url: options.url,
        viewport,
        quality: QUALITY,
        captureBeyondViewport: true,
        clip: { x: 0, y: top, width: profile.width, height: profile.height },
        loadMs: LOAD_MS,
      }, `screen ${screen} (${size}), from ${top} px down`);
      return [shot];
    }

    const first = this.shoot({
      url: options.url,
      viewport,
      quality: QUALITY,
      loadMs: LOAD_MS,
    }, `the first screen (${size})`);

    if (profile.overview === null) {
      return [await first];
    }

    const overview = this.captureOverview(options.url, profile, profile.overview);
    return Promise.all([first, overview]);
  }

  /** Captures a compact first-screen desktop preview suitable for showing to a person. */
  async firstScreen(url: string): Promise<IShot> {
    const profile = DESKTOP_SCREEN;
    return this.shoot({
      url,
      viewport: { width: profile.width, height: profile.height, deviceScaleFactor: 0.5 },
      quality: OVERVIEW_QUALITY,
      loadMs: FIRST_SCREEN_LOAD_MS,
    }, `the first screen (desktop, ${profile.width}×${profile.height}, small)`);
  }

  private async captureOverview(url: string, profile: IScreenProfile, scale: number): Promise<IShot> {
    const viewport = { width: profile.width, height: profile.height, deviceScaleFactor: scale };
    const scaledWidth = Math.round(profile.width * scale);
    const shot = await this.shoot({
      url,
      viewport,
      quality: OVERVIEW_QUALITY,
      fullPage: true,
      loadMs: LOAD_MS,
    }, `the whole page, small (${profile.width} px wide shown at ${scaledWidth})`);

    const measured = JpegInspector.measure(shot.bytes);
    if (!measured || measured.height <= PICTURE_SIDE_MAX) {
      return shot;
    }

    const height = Math.min(OVERVIEW_SCREENS * profile.height, Math.floor(PICTURE_SIDE_MAX / scale));
    const screensShown = Math.round(height / profile.height);
    return this.shoot({
      url,
      viewport,
      quality: OVERVIEW_QUALITY,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: profile.width, height },
      loadMs: LOAD_MS,
    }, `the page from its top, ${screensShown} screens of a longer page, small (${profile.width} px wide shown at ${scaledWidth})`);
  }

  private async shoot(request: IScreenshotRequest, caption: string): Promise<IShot> {
    let bytes: ArrayBuffer;
    try {
      bytes = await this.photographer.captureJpeg(request);
    } catch (caught) {
      if (caught instanceof ScreenshotError || AppError.isAnyAppError(caught)) {
        throw caught;
      }
      throw ScreenshotError.openFailed(request.url, Errors.toError(caught));
    }
    if (!bytes.byteLength || bytes.byteLength > PICTURE_MAX) {
      throw ScreenshotError.invalidSize(request.url, bytes.byteLength);
    }
    return { bytes, type: 'image/jpeg', caption };
  }
}

/** @deprecated Use `new PageScreenshotService(browser).photograph({ url, device, screen })` instead. */
export async function photograph(...args: TPhotographArgs): Promise<IShot[]> {
  const [browser, url, device = 'desktop', screen = 1] = args;
  return new PageScreenshotService(browser).photograph({ url, device, screen });
}

/** @deprecated Use `new PageScreenshotService(browser).firstScreen(url)` instead. */
export function firstScreen(browser: IPagePhotographer | IBrowserBinding, url: string): Promise<IShot> {
  return new PageScreenshotService(browser).firstScreen(url);
}
