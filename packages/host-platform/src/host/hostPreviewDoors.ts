import { MEDIA_SHARE_PATH } from '@mosetta/content/media';
import { previewOpenTarget, previewPageUrl } from '@mosetta/content/preview';
import { IdentityError } from '@mosetta/identity';
import { parsePreviewOverride, PREVIEW_OVERRIDE_PARAM } from '@mosetta/server/previewOverride';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import type { IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import { ANY_LOOK, signViewGrant } from '../tokens/tokens';
import type { ISession } from '../tokens/tokens';
import { callerOf, PREVIEW_GRANT_PARAM } from './gateKeeper';
import type { IHostConfig } from './hostConfigTypes';
import { jsonError } from './hostHeaders';
import { isMember, mayHere } from './people';

const SHARE_HOURS = 24;
const SHARE_HOURS_MAX = 24 * 7;
const OPEN_HOURS = 12;
const PREVIEW_TOKEN_RE = /^[A-Za-z0-9.-]{3,160}$/;

export type TKeepAlive = <T>(work: Promise<T>) => Promise<T>;

export function previewNoticePage(status: number, body: string): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">${body}</body>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

/** a shared preview's answer: kept by no cache, shown to no search engine */
export function asShared(response: Response): Response {
  const shared = new Response(response.body, response);
  shared.headers.set('cache-control', 'no-store');
  shared.headers.set('x-robots-tag', 'noindex, nofollow');
  return shared;
}

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function checkedPreviewGrant(config: IHostConfig, token: string, expiresAtMs: number): Promise<IPreviewResourceGrant | null> {
  if (!config.preview) throw new IdentityError('IDENTITY_UNAVAILABLE');
  try {
    return await config.preview.issue(token, expiresAtMs);
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'FORBIDDEN') return null;
    throw error;
  }
}

export async function readablePreview(config: IHostConfig, token: string): Promise<boolean> {
  if (!parsePreviewToken(token) || !config.preview) return false;
  try {
    await config.preview.issue(token, Date.now() + 60_000);
    return true;
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'FORBIDDEN') return false;
    throw error;
  }
}

async function previewMediaGrant(
  request: Request,
  config: IHostConfig,
  options: { readonly previewToken: string | null; readonly expiresAtMs: number; readonly keepAlive?: TKeepAlive },
): Promise<string | null> {
  if (!options.previewToken || !config.mediaFetch) return null;
  const work = (async () => {
    const response = await config.mediaFetch!(new Request(new URL(MEDIA_SHARE_PATH, request.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ previewToken: options.previewToken, expiresAtMs: options.expiresAtMs }),
    }));
    if (!response.ok) {
      throw new IdentityError(response.status === 401 ? 'INVALID_PASS' : response.status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
    }
    const body = await response.json() as { grant?: unknown };
    if (body.grant !== null && typeof body.grant !== 'string') throw new IdentityError('IDENTITY_UNAVAILABLE');
    return body.grant;
  })();
  return options.keepAlive ? options.keepAlive(work) : work;
}

interface IParsedShareInput {
  readonly previewToken: string | null;
  readonly look: boolean;
  readonly overrideKey: string;
  readonly path: string;
  readonly hours: number;
}

const knownPalettesOf = (providers?: readonly { readonly source?: string }[]): ReadonlySet<string> | undefined => {
  if (!providers?.length) return undefined;
  const set = new Set<string>();
  for (const p of providers) if (p.source) set.add(p.source);
  return set.size ? set : undefined;
};

function validateShareTarget(
  previewToken: unknown,
  previewOverride: unknown,
  knownPalettes?: ReadonlySet<string>,
): { readonly previewToken: string | null; readonly look: boolean; readonly overrideKey: string } | Response {
  const look = previewOverride !== undefined;
  const override = look && previewOverride !== ''
    ? parsePreviewOverride(typeof previewOverride === 'string' ? previewOverride : null, knownPalettes)
    : null;
  if (look && previewOverride !== '' && !override) {
    return jsonReply(400, { error: { code: 'BAD_REQUEST', message: 'previewOverride: palette.block:draft, comma-separated, or palette:draft — or "" for none yet' } });
  }
  if (!(previewToken === undefined && look) && (typeof previewToken !== 'string' || !PREVIEW_TOKEN_RE.test(previewToken))) {
    return jsonReply(400, { error: { code: 'BAD_REQUEST', message: 'previewToken: <page>.<draft>, prefab.<name>.<draft> or <page>.r<n>' } });
  }
  return {
    previewToken: typeof previewToken === 'string' ? previewToken : null,
    look,
    overrideKey: override?.key ?? '',
  };
}

function validateShareInput(
  input: { previewToken?: unknown; previewOverride?: unknown; path?: unknown; hours?: unknown },
  knownPalettes?: ReadonlySet<string>,
): IParsedShareInput | Response {
  const { previewToken, previewOverride, path = '/', hours = SHARE_HOURS } = input;
  const target = validateShareTarget(previewToken, previewOverride, knownPalettes);
  if (target instanceof Response) return target;
  if (typeof path !== 'string' || !/^\/[^?#\s]*$/.test(path) || path.includes('//') || path.includes('\\')) {
    return jsonReply(400, { error: { code: 'BAD_REQUEST', message: 'path: the page\'s address, from /' } });
  }
  if (!Number.isInteger(hours) || (hours as number) < 1 || (hours as number) > SHARE_HOURS_MAX) {
    return jsonReply(400, { error: { code: 'BAD_REQUEST', message: `hours: 1 to ${SHARE_HOURS_MAX}` } });
  }
  return { ...target, path, hours: hours as number };
}

async function issuePreviewResources(
  request: Request,
  config: IHostConfig,
  options: { readonly previewToken: string | null; readonly expiresAtMs: number; readonly keepAlive?: TKeepAlive },
): Promise<{ readonly resource: IPreviewResourceGrant | null; readonly mediaGrant: string | null } | Response> {
  if (!options.previewToken) return { resource: null, mediaGrant: null };
  const resource = await checkedPreviewGrant(config, options.previewToken, options.expiresAtMs);
  if (!resource) return jsonError(404, 'NOT_FOUND');
  const mediaGrant = await previewMediaGrant(request, config, options);
  return { resource, mediaGrant };
}

export async function sharePreview(
  request: Request,
  config: IHostConfig,
  options: { readonly session: ISession; readonly now?: Date; readonly keepAlive?: TKeepAlive },
): Promise<Response> {
  if (request.method !== 'POST') return jsonError(405, 'METHOD');
  if (!config.sessionSecret) return jsonError(501, 'NO_SESSION_KEY');
  let raw: { previewToken?: unknown; previewOverride?: unknown; path?: unknown; hours?: unknown };
  try {
    raw = (await request.json()) as typeof raw;
  } catch {
    // fallback: invalid JSON body maps to 400 BAD_REQUEST
    return jsonReply(400, { error: { code: 'BAD_REQUEST', message: 'a JSON body with previewToken' } });
  }
  const parsed = validateShareInput(raw, knownPalettesOf(config.providers));
  if (parsed instanceof Response) return parsed;
  if (parsed.look && !mayHere(config, options.session.sub, 'code.edit')) return jsonError(403, 'NOT_ALLOWED');

  const now = options.now ?? new Date();
  const url = previewPageUrl(parsed.path, new URL(request.url));
  if (!url) return jsonError(400, 'BAD_PREVIEW');
  const expiresAtMs = now.getTime() + parsed.hours * 3_600_000;
  const issued = await issuePreviewResources(request, config, { previewToken: parsed.previewToken, expiresAtMs, keepAlive: options.keepAlive });
  if (issued instanceof Response) return issued;

  const viewed = { previewToken: parsed.previewToken, override: parsed.look ? ANY_LOOK : null, resource: issued.resource };
  if (viewed.previewToken) url.searchParams.set('previewToken', viewed.previewToken);
  if (parsed.look) url.searchParams.set(PREVIEW_OVERRIDE_PARAM, parsed.overrideKey);
  url.searchParams.set(PREVIEW_GRANT_PARAM, await signViewGrant(options.session, url.hostname, viewed, config.sessionSecret, now, parsed.hours * 3600, issued.mediaGrant, config.projectId));
  return jsonReply(200, { url: url.toString(), expiresAt: new Date(expiresAtMs).toISOString() });
}

export async function openPreview(
  request: Request,
  config: IHostConfig,
  options: { readonly now?: Date; readonly keepAlive?: TKeepAlive } = {},
): Promise<Response> {
  if (request.method !== 'GET') return jsonError(405, 'METHOD');
  const url = new URL(request.url);
  const session = await callerOf(request, config);
  if (!session) {
    if (!config.identity) return jsonError(401, 'SIGN_IN_REQUIRED');
    const start = new URL('/__mosetta__/identity/start', url.origin);
    start.searchParams.set('return', url.toString());
    return new Response(null, { status: 302, headers: { location: start.toString(), 'cache-control': 'no-store' } });
  }
  if (!isMember(config, session.sub)) {
    return previewNoticePage(403, `<p>${session.login.replace(/[&<>"]/g, '')} does not edit this site.</p><p>A preview opens by a link with its key — ask an editor for one.</p>`);
  }
  if (!config.sessionSecret) return jsonError(501, 'NO_SESSION_KEY');
  const target = previewOpenTarget(url);
  if (!target) return jsonError(400, 'BAD_PREVIEW');
  const now = options.now ?? new Date();
  const selected = target.searchParams.get('previewToken');
  const expiresAtMs = now.getTime() + OPEN_HOURS * 3_600_000;
  const issued = await issuePreviewResources(request, config, { previewToken: selected, expiresAtMs, keepAlive: options.keepAlive });
  if (issued instanceof Response) return issued;

  const viewed = { previewToken: selected, override: target.searchParams.has(PREVIEW_OVERRIDE_PARAM) ? ANY_LOOK : null, resource: issued.resource };
  if (viewed.override && !mayHere(config, session.sub, 'code.edit')) return jsonError(403, 'NOT_ALLOWED');
  target.searchParams.set(PREVIEW_GRANT_PARAM, await signViewGrant(session, url.hostname, viewed, config.sessionSecret, now, OPEN_HOURS * 3600, issued.mediaGrant, config.projectId));
  return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}
