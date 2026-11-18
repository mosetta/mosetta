import { ICON_BYTES_MAX, SVG_MAX } from './siteIcon';
import type { ISiteOfCall } from '@mosetta/server-action/core';

export const SITE_ICON_COMMAND_PATH = '/__mosetta__/site/icon';
export interface ISiteIconAsk {
  readonly svg?: string;
  readonly picture?: { readonly type: string; readonly base64: string };
  readonly url?: string;
  readonly draw?: boolean;
  readonly remove?: boolean;
  readonly about?: string;
  readonly colors?: readonly string[];
}
export interface ISiteIconResult { readonly icon: string | null }
export interface ISiteIconPort { set(ask: ISiteIconAsk): Promise<ISiteIconResult> }

export class SiteIconMutationError extends Error {
  constructor(readonly status: number) {
    super('The site icon could not be changed.');
  }
}

/** A typed invocation callback. Credentials and Root storage never enter this client. */
export class SiteIconClient implements ISiteIconPort {
  constructor(private readonly site: ISiteOfCall) {}

  async set(ask: ISiteIconAsk): Promise<ISiteIconResult> {
    const response = await this.site.fetch(SITE_ICON_COMMAND_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ask), redirect: 'manual' });
    if (!response.ok) throw new SiteIconMutationError(response.status);
    const value = await response.json() as ISiteIconResult;
    if (!value || Object.keys(value).some((key) => key !== 'icon') || value.icon !== null && (typeof value.icon !== 'string' || !/^\/favicon\.ico\?i=[a-f0-9]{12}$/.test(value.icon))) throw new SiteIconMutationError(503);
    return value;
  }
}

/** Shape validation only; this value never proves identity, project selection or permissions. */
export function siteIconAskOf(value: unknown): ISiteIconAsk | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !['svg', 'picture', 'url', 'draw', 'remove', 'about', 'colors'].includes(key))) return null;
  const ask = value as ISiteIconAsk;
  if (ask.svg !== undefined && (typeof ask.svg !== 'string' || ask.svg.length > SVG_MAX * 2)
      || ask.url !== undefined && (typeof ask.url !== 'string' || ask.url.length > 2048)
      || ask.draw !== undefined && typeof ask.draw !== 'boolean' || ask.remove !== undefined && typeof ask.remove !== 'boolean'
      || ask.about !== undefined && (typeof ask.about !== 'string' || ask.about.length > 2000)
      || ask.colors !== undefined && (!Array.isArray(ask.colors) || ask.colors.length > 8 || !ask.colors.every((one) => typeof one === 'string' && one.length <= 40))
      || ask.picture !== undefined && (!ask.picture || Object.keys(ask.picture).some((key) => key !== 'type' && key !== 'base64')
        || typeof ask.picture.type !== 'string' || ask.picture.type.length > 100 || typeof ask.picture.base64 !== 'string' || ask.picture.base64.length > Math.ceil(ICON_BYTES_MAX / 3) * 4)) return null;
  const choices = [ask.svg !== undefined, ask.picture !== undefined, ask.url !== undefined].filter(Boolean).length;
  if (choices > 1 || ask.remove === true && (choices > 0 || ask.draw === true) || ask.remove !== true && choices === 0 && ask.draw !== true
      || ask.draw === true && (ask.svg !== undefined || ask.picture !== undefined)) return null;
  return JSON.parse(JSON.stringify(ask)) as ISiteIconAsk;
}
