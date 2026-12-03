import type { IContentMutationTarget } from '@mosetta/content';
import type { IMembership, IUserRef } from '@mosetta/tenancy';
import type { IBrowserBinding, IPagePhotographer } from '@mosetta/web-scout';
import type { TContentKind, TToolArgs } from './mcpToolSchemas';

/** How the tools reach the platform's sites. */
export interface ISiteReach {
  /** The domain shared sites live under: a site is `<site>.<domain>`. */
  readonly projectsDomain: string;
  /** The person's sites. */
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  /** A request to a site's host — the platform's own way there. */
  fetch(request: Request): Promise<Response>;
  /** The full id of the editor's content module the sites run; null — no editor is deployed. */
  contentModule(): Promise<string | null>;
  /** A browser that photographs pages; absent — the tools cannot see. */
  readonly browser?: IPagePhotographer | IBrowserBinding | null;
}

/** Positional argument tuple for legacy `TSiteCall` callbacks. */
export type TSiteCallArgs = readonly [site: string, path: string, body: unknown, method?: string];

/** A call to a site's host as the person — its answer, or a failure the model can read. */
export type TSiteCall = (...args: TSiteCallArgs) => Promise<Record<string, unknown>>;

export interface ISiteCallOptions {
  readonly site: string;
  readonly path: string;
  readonly body?: unknown;
  readonly method?: string;
}

export interface ICatalogEntry {
  readonly id: string;
  readonly reference: {
    readonly namespace: string;
    readonly name: string;
    readonly type: string;
    readonly version: string;
  };
  readonly isRoot?: boolean;
  readonly internal?: boolean;
  readonly hasEditor?: boolean;
  /** The JSON Schema of the block's settings, when the block describes them. */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** The block's page — what its sides say of it in doc comments, Markdown — where it is fetched from; absent: none. */
  readonly docUrl?: string;
}

export interface IListedPage {
  readonly name: string;
  readonly target: IContentMutationTarget;
  readonly meta: { readonly scopeId: string; readonly live: number | null; readonly locked?: boolean };
  readonly livePattern: string | null;
  readonly drafts: readonly {
    readonly id: string;
    readonly seq: number;
    readonly title?: string;
    readonly baseRev?: number;
    readonly createdAt: string;
    readonly pattern: string | null;
  }[];
}

export interface IPreviewLinkOptions {
  readonly site: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly draft: string;
  readonly pattern: unknown;
  readonly hours?: number;
}

export interface IDraftReadOptions {
  readonly site: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly draftId: string;
}

export interface IPageReadOptions {
  readonly site: string;
  readonly kind: TContentKind;
  readonly name: string;
  readonly args: TToolArgs;
}

export const EDITOR_NAMESPACE = '@mosetta/editor';
export const PAGE_PRESET = 'pagePreset';
export const PREVIEW_HOURS = 24;
