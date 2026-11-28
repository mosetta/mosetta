export { ScoutError, ScreenshotError } from './errors';
export type {
  IScoutErrorOptions,
  IScreenshotErrorOptions,
  TScoutErrorCode,
  TScreenshotErrorCode,
} from './errors';

export { HtmlText, absoluteUrl, decodeEntities } from './page/htmlText';
export { HtmlContentExtractor, readablePage } from './page/webPage';
export type { IWebPage, IWebPageImage } from './page/webPage';

export { SiteAddressValidator, siteAddress } from './scout/siteAddress';
export {
  SiteAnalyzer,
  colorsOf,
  fontsOf,
  hostOf,
  outlineOf,
  platformOf,
} from './scout/siteAnalyzer';
export { WebScoutClient, scoutSite } from './scout/scout';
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

export { JpegInspector, jpegSize } from './screenshots/jpegInspector';
export {
  BrowserBindingPhotographer,
  CloudflareBrowserRestAdapter,
  HttpBrowserPhotographer,
  ScreenshotProviderResolver,
  ScreenshotTransport,
  browserBindingPhotographer,
  browserOverRest,
  cloudflareBrowserPhotographer,
  httpBrowserPhotographer,
  photographerOfSettings,
} from './screenshots/screenshotProviders';
export { PageScreenshotService, firstScreen, photograph } from './screenshots/screenshots';
