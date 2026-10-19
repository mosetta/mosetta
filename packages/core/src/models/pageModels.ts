import type { IAddressing } from '../languages';
import { IBlueprintNode } from './commonModels';

/**
 * What the request URL said to the page's route pattern: named segments (`{slug}`), a rest
 * segment (`{...path}`, an array) and captured query values (`?q={query}`). Stamped into the
 * envelope by the server render; a page reads it with `useRoute()`.
 */
export interface IRouteMatch {
  readonly pattern: string;
  readonly params: Readonly<Record<string, string | string[]>>;
  readonly query: Readonly<Record<string, string>>;
  /** the language the address names (ISO 639-1); the project's default when the URL names none */
  readonly lang?: string;
  /** how addresses name the language, and the project's languages — read by the routing hooks
   *  (`useHref`, `useLanguages`); a block has no business with it */
  readonly addressing?: IAddressing;
  /** the request's path without its language (`/blog/x` for `/ru/blog/x`) */
  readonly path?: string;
  /** every value of the request's query string (`query` holds only those the pattern captures) */
  readonly search?: Readonly<Record<string, string>>;
}

export interface IBlueprint extends IBlueprintNode {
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
  readonly page: IBlueprint;
}
