export { ScoutError, ScreenshotError } from './errors';
export type {
  IScoutErrorOptions,
  IScreenshotErrorOptions,
  TScoutErrorCode,
  TScreenshotErrorCode,
} from './errors';

export { HtmlText } from './page/htmlText';
export { HtmlContentExtractor } from './page/webPage';
export type { IWebPage, IWebPageImage } from './page/webPage';

export { SiteAddressValidator } from './scout/siteAddress';
export { SiteAnalyzer } from './scout/siteAnalyzer';
export { WebScoutClient } from './scout/scout';
export type { IScoutFacts, IWebScoutClientOptions } from './scout/scout';

export { PICTURE_SIDE_MAX } from './screenshots/screenshotTypes';
export type {
  IBrowserBinding,
  ICloudflareBrowserRest,
  IHttpBrowserOptions,
  IPagePhotographer,
  IPhotographOptions,
  IScreenshotClip,
  IScreenshotDimensions,
  IScreenshotRequest,
  IScreenshotViewport,
  IShot,
  TDevice,
  TPhotographArgs,
} from './screenshots/screenshotTypes';

export { JpegInspector } from './screenshots/jpegInspector';
export {
  BrowserBindingPhotographer,
  CloudflareBrowserRestAdapter,
  HttpBrowserPhotographer,
  ScreenshotProviderResolver,
  ScreenshotTransport,
} from './screenshots/screenshotProviders';
export { PageScreenshotService } from './screenshots/screenshots';
