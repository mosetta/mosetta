import type { ISiteOfCall } from '@mosetta/server-action/core';
import { ContentBaseError } from './errors';
import { ICON_BYTES_MAX, SVG_MAX } from './siteIcon';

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

const ALLOWED_ASK_KEYS = new Set(['svg', 'picture', 'url', 'draw', 'remove', 'about', 'colors']);
const MAX_PICTURE_BASE64 = Math.ceil(ICON_BYTES_MAX / 3) * 4;

export class SiteIconMutationError extends ContentBaseError {
  override readonly status: number;

  constructor(status: number) {
    super({
      appErrorType: 'SITE_ICON_MUTATION_FAILED',
      message: 'The site icon could not be changed.',
      status,
      exposure: 'public',
    });
    this.status = status;
  }
}

/** A typed invocation callback. Credentials and Root storage never enter this client. */
export class SiteIconClient implements ISiteIconPort {
  constructor(private readonly site: ISiteOfCall) {}

  async set(ask: ISiteIconAsk): Promise<ISiteIconResult> {
    const response = await this.site.fetch(SITE_ICON_COMMAND_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ask),
      redirect: 'manual',
    });
    if (!response.ok) throw new SiteIconMutationError(response.status);
    const value = await response.json() as ISiteIconResult;
    const validIcon = value.icon === null || (typeof value.icon === 'string' && /^\/favicon\.ico\?i=[a-f0-9]{12}$/.test(value.icon));
    if (!value || Object.keys(value).some((key) => key !== 'icon') || !validIcon) {
      throw new SiteIconMutationError(503);
    }
    return value;
  }
}

function isValidOptionalString(value: unknown, maxLength: number): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= maxLength);
}

function isValidPicture(picture: unknown): boolean {
  if (picture === undefined) return true;
  if (!picture || typeof picture !== 'object' || Array.isArray(picture)) return false;
  if (Object.keys(picture).some((key) => key !== 'type' && key !== 'base64')) return false;
  const raw = picture as { type?: unknown; base64?: unknown };
  return typeof raw.type === 'string'
    && raw.type.length <= 100
    && typeof raw.base64 === 'string'
    && raw.base64.length <= MAX_PICTURE_BASE64;
}

function isValidColors(colors: unknown): boolean {
  if (colors === undefined) return true;
  return Array.isArray(colors)
    && colors.length <= 8
    && colors.every((one) => typeof one === 'string' && one.length <= 40);
}

function isValidAskMode(ask: ISiteIconAsk): boolean {
  const choices = [ask.svg !== undefined, ask.picture !== undefined, ask.url !== undefined].filter(Boolean).length;
  if (choices > 1) return false;
  if (ask.remove === true) return choices === 0 && ask.draw !== true;
  if (ask.draw === true) return ask.svg === undefined && ask.picture === undefined;
  return choices > 0;
}

/** Shape validation only; this value never proves identity, project selection or permissions. */
export function siteIconAskOf(value: unknown): ISiteIconAsk | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some((key) => !ALLOWED_ASK_KEYS.has(key))) return null;
  const ask = value as ISiteIconAsk;
  const validScalars = isValidOptionalString(ask.svg, SVG_MAX * 2)
    && isValidOptionalString(ask.url, 2048)
    && isValidOptionalString(ask.about, 2000)
    && (ask.draw === undefined || typeof ask.draw === 'boolean')
    && (ask.remove === undefined || typeof ask.remove === 'boolean');
  if (!validScalars || !isValidColors(ask.colors) || !isValidPicture(ask.picture) || !isValidAskMode(ask)) {
    return null;
  }
  return JSON.parse(JSON.stringify(ask)) as ISiteIconAsk;
}
