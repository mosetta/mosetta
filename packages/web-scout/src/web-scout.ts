export {
  ScoutError,
  colorsOf,
  fontsOf,
  hostOf,
  outlineOf,
  platformOf,
  scoutSite,
  siteAddress,
} from './scout/scout';
export type { IScoutFacts } from './scout/scout';
export { absoluteUrl, decodeEntities, readablePage } from './page/webPage';
export type { IWebPage } from './page/webPage';
export {
  PICTURE_SIDE_MAX,
  ScreenshotError,
  browserBindingPhotographer,
  browserOverRest,
  cloudflareBrowserPhotographer,
  firstScreen,
  httpBrowserPhotographer,
  jpegSize,
  photograph,
  photographerOfSettings,
} from './screenshots/screenshots';
export type {
  IBrowserBinding,
  ICloudflareBrowserRest,
  IHttpBrowserOptions,
  IPagePhotographer,
  IScreenshotClip,
  IScreenshotRequest,
  IShot,
  TDevice,
} from './screenshots/screenshots';
