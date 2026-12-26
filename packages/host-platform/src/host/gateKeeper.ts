import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, PUBLISH_TARGET_HEADER, IDENTITY_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { PRIVATE_PAGE_HEADER, RETIRED_VERSIONS_HEADER } from '@mosetta/server/factoryGate';
import { splitPath } from '@mosetta/server/routes';
import { PREVIEW_SHARE_PATH } from '../internal/internalAuth';
import { PREVIEW_TOKEN_RE, previewCookieOf, previewCookiesOf, setPreviewCookie } from './previewCookies';
import { ANY_LOOK, cookieValues, verifyPreviewGrant, verifyViewGrant } from '../tokens/tokens';
import { parsePreviewOverride, PREVIEW_OVERRIDE_PARAM } from '@mosetta/server/previewOverride';
import { holdsLook, lookCookie } from './previewOverride';
import { hostSessionOf } from './hostIdentity';
import type { IHostSession } from './hostIdentity';
import type { IHostConfig } from './hostConfigTypes';
import { PROJECT_ACCESS_HEADER, ProjectAccess } from '@mosetta/server-action/access';
import type { IProjectAccessContext, IProjectAllowance } from '@mosetta/server-action/access';

/** what the gate reads: the host's config */
export type TGateConfig = IHostConfig;

// The gate reads the selected credential through one event-local identity port. Public page
// routing stays anonymous; protected execution obtains fresh bounded access later.

export const RECOVERY_PATH = '/__mosetta__/distributions/recovery';
const ACTIONS_PREFIX = '/api/server-action/';
const PREVIEW_PARAM = 'previewToken';
export { IDENTITY_HEADER };

// Link view keys (?previewGrant=) are traded for host cookies and stripped from the URL.
export const PREVIEW_GRANT_PARAM = 'previewGrant';
export { PREVIEW_SHARE_PATH };

const pagePath = (pathname: string): string => `/${splitPath(pathname).join('/')}`;
const underPage = (path: string, page: string): boolean => path === page || path.startsWith(`${page === '/' ? '' : page}/`);

export function isEditingSurface(url: URL, config: Pick<IHostConfig, 'editPages'>): boolean {
  const path = pagePath(url.pathname);
  return (config.editPages ?? []).some((page) => underPage(path, pagePath(page))) || url.pathname.startsWith(ACTIONS_PREFIX);
}

/** True when Origin or Sec-Fetch-Site indicates a cross-origin browser request. */
export function crossOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(request.url).origin) return true;
  const site = request.headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin' && site !== 'none';
}

const changes = (request: Request): boolean => request.method !== 'GET' && request.method !== 'HEAD';

const wantsHtml = (request: Request): boolean => request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');

/** who calls a server action without editing the project: nobody signed in, or somebody who does not edit it */
export type TVisitor = 'anonymous' | 'not-editor';

export interface IGateKeeperVerdict {
  readonly admittedProjectId?: string;
  /** the answer to send instead — null lets the request through */
  readonly response: Response | null;
  /** the person, when the request is admitted with one */
  readonly session: IHostSession | null;
  /**
   * a server action called by somebody who does not edit the project: let on as a VISITOR — the
   * action decides whether it answers (its `authorize`), the host limits the call first
   */
  readonly visitor?: TVisitor;
}

/** A selected browser session only. Explicit Authorization never falls back to its cookie. */
export async function sessionOf(_request: Request, config: TGateConfig): Promise<IHostSession | null> {
  return config.identity ? hostSessionOf(await config.identity.browserSession()) : null;
}

/** The actual selected credential, preserving its kind and current project ceiling. */
export async function callerOf(_request: Request, config: TGateConfig): Promise<IHostSession | null> {
  return config.identity ? hostSessionOf(await config.identity.caller()) : null;
}

const html = (status: number, body: string): Response => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">${body}</body>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
);

/**
 * The key of a link, when it shows what the link asks for — on its host, unexpired — or null: the
 * preview it names exactly; a look — any rules, for a key that lets its holder look with any
 * drafts, else exactly its own.
 */
async function keyOfLink(
  ...args: [url: URL, secret: string, now: Date, knownPalettes?: ReadonlySet<string> | readonly string[], projectId?: string | null]
): Promise<{ key: string; exp: number; previewToken: string | null; look: boolean } | null> {
  const [url, secret, now, knownPalettes, projectId] = args;
  const key = url.searchParams.get(PREVIEW_GRANT_PARAM);
  const verified = key === null ? null : await verifyViewGrant(key, url.hostname, secret, now, projectId);
  if (!verified) return null;
  const previewToken = url.searchParams.get(PREVIEW_PARAM);
  const rules = url.searchParams.get(PREVIEW_OVERRIDE_PARAM);
  const override = rules === null || rules === '' ? null : parsePreviewOverride(rules, knownPalettes)?.key ?? rules;
  const granted = verified.viewed.override;
  const lookFits = granted === ANY_LOOK ? true : granted === override;
  if (verified.viewed.previewToken !== previewToken || !lookFits) return null;
  return { key: key!, exp: verified.grant.exp, previewToken, look: granted !== null };
}

/**
 * A link with a view key traded for cookies of this host — a preview's, a look's — and the way back
 * to the address without the key. The key must show exactly what the link asks for; a key for
 * another view, another host, or one expired is refused, said why. Null — no key here, an action
 * path, or an explicitly configured editing surface requested by anyone other than an already
 * signed-in editor of this site (a shared link never opens an editing surface for visitors).
 */
async function ensurePreviewLinkOpenable(
  held: { readonly key: string; readonly previewToken: string },
  url: URL,
  context: { readonly config: Pick<IHostConfig, 'sessionSecret' | 'preview' | 'projectId'>; readonly now: Date },
): Promise<Response | null> {
  const verified = await verifyViewGrant(held.key, url.hostname, context.config.sessionSecret!, context.now, context.config.projectId ?? url.hostname);
  if (!verified?.viewed.resource || !context.config.preview) return html(403, '<p>This preview is unavailable.</p>');
  try {
    await context.config.preview.open(held.previewToken, verified.viewed.resource);
    return null;
  } catch {
    // fallback: unopenable preview resource is treated as unavailable
    return html(403, '<p>This preview is unavailable.</p>');
  }
}

async function mayTradeOnPath(url: URL, config: Pick<IHostConfig, 'editPages' | 'identity'>): Promise<boolean> {
  if (url.pathname.startsWith(ACTIONS_PREFIX)) return false;
  const path = pagePath(url.pathname);
  if (!(config.editPages ?? []).some((page) => underPage(path, pagePath(page)))) return true;
  const caller = await config.identity?.caller() ?? null;
  return Boolean(caller?.current.may.length);
}

export async function tradeViewLink(
  request: Request,
  config: Pick<IHostConfig, 'sessionSecret' | 'editPages' | 'preview' | 'identity' | 'projectId'> & { readonly providers?: readonly { readonly source?: string }[] },
  now = new Date(),
): Promise<Response | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const url = new URL(request.url);
  const key = url.searchParams.get(PREVIEW_GRANT_PARAM);
  const secret = config.sessionSecret;
  if (key === null || !secret || !(await mayTradeOnPath(url, config))) return null;
  const knownPalettes = config.providers?.length ? new Set(config.providers.flatMap((p) => (p.source ? [p.source] : []))) : undefined;
  const held = await keyOfLink(url, secret, now, knownPalettes, config.projectId ?? url.hostname);
  if (!held) return html(403, '<p>This link has expired, or it is not for this page.</p><p>Ask whoever shared it for a new one.</p>');
  if (held.previewToken) {
    const denied = await ensurePreviewLinkOpenable({ key: held.key, previewToken: held.previewToken }, url, { config, now });
    if (denied) return denied;
  }
  const maxAge = Math.max(1, held.exp - Math.floor(now.getTime() / 1000));
  const clean = new URL(url);
  clean.searchParams.delete(PREVIEW_GRANT_PARAM);
  const headers = new Headers({ location: clean.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  if (held.previewToken) setPreviewCookie(headers, request, { token: held.previewToken, key, maxAge });
  if (held.look) headers.append('set-cookie', lookCookie(key, maxAge));
  return new Response(null, { status: 302, headers });
}

/**
 * Whether a request holds a view good for its host — a link's key, a look's cookie (every page and
 * action of the site), a preview's cookie (that preview, and the server actions the page such a
 * preview opened calls: its blocks ask the host with the cookie only, no link). An installation
 * closed to a list of addresses (stage) lets such a request on to the gate: a shared view works for
 * whoever holds it, wherever they are — the browser that photographs a draft for an assistant
 * included. The gate then decides as anywhere (an action answers whom its `authorize` admits).
 */
export async function opensSharedView(
  ...args: [request: Request, secret: string | null | undefined, now?: Date, knownPalettes?: ReadonlySet<string> | readonly string[], projectId?: string]
): Promise<boolean> {
  const [request, secret, now = new Date(), knownPalettes, projectId] = args;
  if (!secret) return false;
  const url = new URL(request.url);
  const reads = request.method === 'GET' || request.method === 'HEAD';
  if (reads && await keyOfLink(url, secret, now, knownPalettes, projectId)) return true;
  if (await holdsLook(request, secret, now, projectId)) return true;
  if (url.pathname.startsWith(ACTIONS_PREFIX)) {
    for (const { previewToken, grant } of previewCookiesOf(request)) {
      if (await verifyPreviewGrant(grant, url.hostname, previewToken, secret, now, projectId)) return true;
    }
    return false;
  }
  if (!reads) return false;
  const previewToken = url.searchParams.get(PREVIEW_PARAM);
  if (!previewToken || !PREVIEW_TOKEN_RE.test(previewToken)) return false;
  for (const grant of cookieValues(request, previewCookieOf(previewToken))) {
    if (await verifyPreviewGrant(grant, url.hostname, previewToken, secret, now, projectId)) return true;
  }
  return false;
}

/**
 * Whether a server action's call comes from a preview the browser holds the key of: the call names
 * the preview it comes from (its block's origin, `preview=<token>&node=…`) and the browser holds a
 * cookie a link with a view key left for that very preview. Such a call may read that preview's
 * draft — the key was given for it; another preview's draft it may not.
 */
export async function callFromHeldPreview(request: Request, secret: string | null | undefined, now = new Date()): Promise<boolean> {
  const origin = request.headers.get(BLOCK_ORIGIN_HEADER);
  const previewToken = origin ? new URLSearchParams(origin).get('preview') : null;
  if (!secret || !previewToken || !PREVIEW_TOKEN_RE.test(previewToken)) return false;
  const host = new URL(request.url).hostname;
  for (const grant of cookieValues(request, previewCookieOf(previewToken))) {
    if (await verifyPreviewGrant(grant, host, previewToken, secret, now)) return true;
  }
  return false;
}

/**
 * Whether a request opens a PREVIEW (`?previewToken=`, a page's draft or revision) the browser holds
 * the key of — the cookie a link with a view key left. A preview opens by its key alone: an editor's
 * workbench asks for one too (PREVIEW_OPEN_PATH, project.ts), nobody's identity opens one.
 */
export async function holdsPreview(
  ...args: [request: Request, previewToken: string, secret: string | null | undefined, now?: Date, projectId?: string | null]
): Promise<boolean> {
  const [request, previewToken, secret, now = new Date(), projectId] = args;
  if (!secret || !PREVIEW_TOKEN_RE.test(previewToken)) return false;
  const host = new URL(request.url).hostname;
  for (const held of cookieValues(request, previewCookieOf(previewToken))) {
    if (await verifyPreviewGrant(held, host, previewToken, secret, now, projectId)) return true;
  }
  return false;
}

function unauthenticatedVerdict(request: Request, url: URL, config: TGateConfig): IGateKeeperVerdict {
  if (url.pathname.startsWith(ACTIONS_PREFIX)) return { response: null, session: null, visitor: 'anonymous' };
  if (wantsHtml(request) && config.identity) {
    const start = new URL('/__mosetta__/identity/start', url.origin);
    start.searchParams.set('return', url.pathname + url.search + url.hash);
    return { response: Response.redirect(start.toString(), 302), session: null };
  }
  return { response: new Response(JSON.stringify({ error: { code: 'SIGN_IN_REQUIRED', message: 'sign in to edit' } }), { status: 401, headers: { 'content-type': 'application/json; charset=utf-8' } }), session: null };
}

export async function gateKeeper(request: Request, config: TGateConfig, options: { readonly routedAction?: boolean } = {}): Promise<IGateKeeperVerdict> {
  const url = new URL(request.url);
  if (!isEditingSurface(url, config)) return { response: null, session: null };
  if (!request.headers.has('authorization') && changes(request) && crossOrigin(request)) {
    return { response: new Response(JSON.stringify({ error: { code: 'CROSS_ORIGIN', message: 'editing requests come from this site only' } }), { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } }), session: null };
  }
  if (options.routedAction && url.pathname.startsWith(ACTIONS_PREFIX)) return { response: null, session: null };
  const caller = await config.identity?.caller() ?? null;
  const session = hostSessionOf(caller);
  if (!session) return unauthenticatedVerdict(request, url, config);
  if (!caller!.current.may.length) {
    if (url.pathname.startsWith(ACTIONS_PREFIX)) return { response: null, session, visitor: 'not-editor' };
    return { response: new Response(`${session.login} is not an editor of this project`, { status: 403 }), session };
  }
  return { response: null, session, admittedProjectId: caller!.current.projectId };
}

function cleanRoutingHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  for (const name of [IDENTITY_HEADER, SERVICE_CALL_HEADER, SITE_HEADER, BLOCK_GIVEN_HEADER, BLOCK_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, PUBLISH_TARGET_HEADER, PROJECT_ACCESS_HEADER, PRIVATE_PAGE_HEADER, RETIRED_VERSIONS_HEADER, 'x-mosetta-variants', 'x-mosetta-variants-preview', 'x-mosetta-vouched']) headers.delete(name);
  for (const name of [...headers.keys()]) if (name.startsWith('x-mosetta-service-')) headers.delete(name);
  return headers;
}

/** Remove externally supplied host routing words before FactoryGate makes any routing decision. */
export function stripHostRouting(request: Request): Request {
  return new Request(request, { headers: cleanRoutingHeaders(request) });
}

/** Safe metadata only; the selected Authorization credential never reaches a palette. */
export function withIdentity(request: Request, session: IHostSession | null, may?: readonly IProjectAllowance[]): Request {
  const headers = cleanRoutingHeaders(request);
  headers.delete('authorization');
  if (session) {
    const identity = JSON.stringify({
      id: session.sub,
      via: session.via,
      login: session.login,
      kind: session.kind,
      sessionId: session.sessionId,
      tokenId: session.tokenId,
      through: [...session.through],
      ...(may !== undefined ? { may } : {}),
    });
    // Headers use ByteString; escape UTF-16 code units while preserving the JSON wire contract.
    headers.set(IDENTITY_HEADER, identity.replace(/[\u0080-\uffff]/g, (unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')));
  }
  return new Request(request, { headers });
}

/** Bind the target on the new request owned by withIdentity, before exposing it to any caller. */
export function withProjectIdentity(
  ...args: [request: Request, session: IHostSession | null, context: IProjectAccessContext, may?: readonly IProjectAllowance[]]
): Request {
  const [request, session, context, may] = args;
  const inward = withIdentity(request, session, may);
  const valid = ProjectAccess.context(context);
  if (valid) inward.headers.set(PROJECT_ACCESS_HEADER, JSON.stringify(valid));
  return inward;
}
