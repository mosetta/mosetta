import { IModuleTreeNode } from './commonModels';

/**
 * What the request URL said to the page's route pattern: named segments (`{slug}`), a rest
 * segment (`{...path}`, an array) and captured query values (`?q={query}`). Stamped into the
 * envelope by the server render; a page reads it with `useRoute()`.
 */
export interface IRouteMatch {
  readonly pattern: string;
  readonly params: Readonly<Record<string, string | string[]>>;
  readonly query: Readonly<Record<string, string>>;
  /** the language the page renders in (ISO 639-1); the default when the URL names none */
  readonly lang?: string;
  /** false when this language lacks translations for some of the page's strings (default text shown) */
  readonly translated?: boolean;
}

export interface IPage extends IModuleTreeNode {
  readonly pattern: string;
  /** the route match of the current request (server-stamped; absent in a bare static build) */
  readonly route?: IRouteMatch;
  /**
   * Module rendered in place of a branch that failed. Optional because a page document may simply
   * not name one — every reader already guards, and the boot envelope has always been typed that
   * way (the manager used to take it through a cast).
   */
  readonly fallback?: string;
}

export interface IWithPage {
  readonly page: IPage;
}
