import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { HOST_PROJECT, hostMediaPath, INSTALLATIONS_PATH, SERVICES_PATH } from './hostConfigTypes';
import type { IHostConfig } from './hostConfigTypes';
import { MEDIA_SHARE_PATH } from '@mosetta/content/media';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import { ProjectAccess } from '@mosetta/server-action/access';
// THE HOST (ADR-0083): what serves ONE project once the request reached it — on the platform's
// Workers, on a Worker of its own, or on workerd on a server of its own. The project's description
// (with what it keeps for the editor), the editor's own doors (the translator, a media upload,
// previews, dictation, the project's notes, a person's kept conversations, the project's secrets),
// the gate on the editing surfaces, and the runner. Nothing of the platform's is here — no registry,
// cabinet, GitHub, interview or assistant: the platform plugs its routes in (project.ts), a host of
// its own (hostWorker.ts) has none. A host module never imports a platform one.
import { DISABLED_DISTRIBUTIONS_HEADER } from '@mosetta/server/factoryGate';
import type { FactoryGate, IFactoryTelemetry, TRequestExecution } from '@mosetta/server/factoryGate';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry';
import { dailyVisitorHash, signIngestToken } from '@mosetta/telemetry/token';
import { handleHostTelemetry, hasSyncedProjectSchema, syncProjectTelemetrySchema, TELEMETRY_BEACON_PATH, TELEMETRY_PATH } from './hostTelemetry';
import type { IResponseCache } from '@mosetta/server/types';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { PUBLIC_ORIGIN_HEADER } from '@mosetta/server/seo';
import { MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { hostGrantThrough } from '../bridges/hostResourceStore';
import { handleTranslate, TRANSLATE_PATH } from '@mosetta/content/i18n';
import { StoreConnectors } from '@mosetta/stores';
import { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, parseCaller, encodeSite, SITE_HEADER } from '@mosetta/server-action/core';
import type { ISiteCode } from '@mosetta/server-action/core';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import { PROJECT_INFO_PATH } from '@mosetta/content/host';
import type { THostCapabilities } from '@mosetta/content/host';
import { PREVIEW_OPEN_PATH, previewOpenTarget } from '@mosetta/content/preview';
import { parsePreviewOverride } from '@mosetta/server/previewOverride';
import { gateKeeper, callerOf, crossOrigin, holdsPreview, isEditingSurface, PREVIEW_GRANT_PARAM, PREVIEW_SHARE_PATH, stripHostRouting, tradeViewLink, withIdentity } from './gateKeeper';
import { ANY_LOOK, signViewGrant } from '../tokens/tokens';
import { isMember, mayHere, mayOf } from './people';
import type { ISession } from '../tokens/tokens';
import { handleHostSecrets, SECRETS_PATH, secretsThrough } from './hostSecrets';
import { IdentityError } from '@mosetta/identity';
import { hostSessionOf } from './hostIdentity';
import type { IHostSession } from './hostIdentity';
import { withDefaultIcon } from './siteIcon';
import { siteIconAddress } from '@mosetta/content/siteIcon';
import { asLooked, lookOf, PREVIEW_DRAFTS_PATH, PREVIEW_OVERRIDE_PARAM, serveDrafts, withLook } from './previewOverride';

export const edgeCache = (): IResponseCache | null => {
  const store = (globalThis as { caches?: { default?: IResponseCache } }).caches?.default;
  return store ?? null;
};

// The project's PUBLIC self-description: what a cabinet (or any client of the platform) may
// learn about a project without secrets — its host, the origin the public sees it under, its
// published routes, and whether the caller (by session) may edit it — and what the host keeps for
// the editor. The dogfood invariant in one endpoint: the cabinet has no privileged door, it reads
// this like anybody else.
export const PROJECT_PATH = PROJECT_INFO_PATH;

/**
 * What a host adds to the host — the platform (project.ts): its own routes, before the gate, the
 * capabilities they keep for the editor, what they add to the project's description, and which of
 * its paths answer by who edits. `again` serves a request anew, the extension included.
 */
export interface IHostExtension<C extends IHostConfig> {
  capabilities(config: C): THostCapabilities;
  describe(config: C): Readonly<Record<string, unknown>>;
  needsEditors(pathname: string): boolean;
  serve(request: Request, config: C, ctx: IHostContext | undefined, again: (request: Request) => Promise<Response>): Promise<Response | null>;
}

/**
 * What the host itself keeps for the editor beyond the protocol's routes, by name → the path where
 * it answers: only what it can serve here — no root key, no secrets. (A site's notes, journal, links
 * and conversations are the editor's own code — ADR-0088.)
 */
export function hostCapabilitiesOf(config: IHostConfig): THostCapabilities {
  const declared: Partial<Record<keyof THostCapabilities, string>> = {};
  if (config.mediaFetch) declared.media = MEDIA_UPLOAD_PATH;
  if (config.secrets) declared.secrets = SECRETS_PATH;
  // a site takes services where its host keeps their connections (in the site's secrets) and signs
  if (config.serviceCall) declared.services = SERVICES_PATH;
  if (config.telemetry?.reader) declared.telemetry = TELEMETRY_PATH;
  return declared;
}

async function describeProject<C extends IHostConfig>(request: Request, config: C, extension: IHostExtension<C> | null): Promise<Response> {
  const url = new URL(request.url);
  const session = await callerOf(request, config);
  let pages: { pattern: string; name: string; rev: number }[] = [];
  let icon: string | null = null;
  try {
    const content = new StoreConnectors(config.providers).pick('content', 'get');
    if (content) {
      const response = await content.get(MANIFEST_PATH);
      if (response.ok) {
        const manifest = parseSiteManifest(await response.json());
        if (manifest) {
          pages = manifest.routes.map(({ pattern, name, rev }) => ({ pattern, name, rev }));
          icon = manifest.icon ? siteIconAddress(manifest.icon.tag) : null;
        }
      } else {
        await response.body?.cancel();
      }
    }
  } catch { /* the store is unreachable — the description stays honest about it below */ }
  const capabilities = { ...hostCapabilitiesOf(config), ...extension?.capabilities(config) };
  return new Response(JSON.stringify({
    host: url.host,
    publicOrigin: config.publicOrigin,
    workbench: config.editPages[0] ?? '/workbench',
    pages,
    signedIn: session ? { id: session.sub, via: session.via, login: session.login } : null,
    editor: session ? isMember(config, session.sub) : false,
    // what they may do here — the workbench offers what they may, the actions decide
    may: session ? mayOf(config, session.sub) : [],
    // where the person signs out: the workbench's account corner links there
    authOrigin: config.identity ? url.origin + '/__mosetta__/identity' : null,
    accountUrl: config.accountUrl ?? null,
    // what the editor no longer offers: the distributions the project turned off
    disabledDistributions: config.disabledDistributions ?? [],
    // what this host keeps for the editor, and where: the editor offers that and nothing else
    capabilities,
    // the project's face (ADR-0082): its own icon's address on the site, null — it has none
    icon,
    ...extension?.describe(config),
  }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

/** the host's paths whose answer depends on who may edit */
export function hostNeedsEditors(pathname: string): boolean {
  return pathname === CONTENT_COMMAND_PATH || pathname === PROJECT_PATH || pathname === TRANSLATE_PATH || pathname === MEDIA_UPLOAD_PATH || pathname === PREVIEW_SHARE_PATH
    || pathname === PREVIEW_OPEN_PATH || pathname === SECRETS_PATH || pathname === SERVICES_PATH
    || pathname === TELEMETRY_PATH || pathname.startsWith(`${TELEMETRY_PATH}/`);
}

/**
 * The project's public origin for the render — canonical addresses, alternates, the sitemap name
 * it, never the host the request reached us on (a client's proxy serves our pages under their
 * domain). Set only here; one arriving from outside is dropped.
 */
export function withPublicOrigin(request: Request, publicOrigin: string): Request {
  const headers = new Headers(request.headers);
  headers.delete(PUBLIC_ORIGIN_HEADER);
  if (publicOrigin) headers.set(PUBLIC_ORIGIN_HEADER, publicOrigin);
  return new Request(request, { headers });
}

export const jsonError = (status: number, code: string): Response => new Response(JSON.stringify({ error: { code } }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

/** Rebuild only one event's allowance view from the selected credential's current ceiling. */
export async function boundedHostConfig<C extends IHostConfig>(config: C): Promise<C> {
  const caller = await config.identity?.caller() ?? null;
  return { ...config, people: new Map(caller ? [[caller.person.id, caller.current.may]] : []),
    scopeIds: caller?.current.scopeIds ?? config.scopeIds ?? [] };
}

export async function editorsOnly(request: Request, config: IHostConfig, answer: (session: IHostSession) => Promise<Response>): Promise<Response> {
  if (!request.headers.has('authorization') && request.method !== 'GET' && request.method !== 'HEAD' && crossOrigin(request)) return jsonError(403, 'CROSS_ORIGIN');
  const caller = await config.identity?.caller() ?? null;
  const session = hostSessionOf(caller);
  if (!session) return jsonError(401, 'SIGN_IN_REQUIRED');
  if (!caller!.current.may.length) return jsonError(403, 'FORBIDDEN');
  return answer(session);
}

// SHARING A PREVIEW: an editor asks for a link that shows one draft (or revision) of this site to
// whoever opens it, read only, without signing in, for a while (a day unless asked, a week at
// most). The key that signs it stays here; the link names who shared it.
//
//   POST /__mosetta__/preview/share {"previewToken": "<page>.<draft>", "path": "/blog/x", "hours": 24}
//   → {"url": "https://<site>/blog/x?previewToken=…&previewGrant=…", "expiresAt": "…"}
//
// The link may be a look with draft blocks too (ADR-0076) — `"previewOverride": "acme.button:12"`
// (or `""`: none chosen yet) — under the same key, which lets its holder look with any of the site's
// drafts (the page's corner menu changes them); with no previewToken, a look at the live page.
const SHARE_HOURS = 24;
const SHARE_HOURS_MAX = 24 * 7;
const PREVIEW_TOKEN_RE = /^[A-Za-z0-9.-]{3,160}$/;

async function checkedPreviewGrant(config: IHostConfig, token: string, expiresAtMs: number) {
  if (!config.preview) throw new IdentityError('IDENTITY_UNAVAILABLE');
  try {
    return await config.preview.issue(token, expiresAtMs);
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'FORBIDDEN') return null; throw error;
  }
}

async function readablePreview(config: IHostConfig, token: string): Promise<boolean> {
  if (!parsePreviewToken(token) || !config.preview) return false;
  try {
    await config.preview.issue(token, Date.now() + 60_000); return true;
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'FORBIDDEN') return false; throw error;
  }
}

async function previewMediaGrant(
  request: Request,
  config: IHostConfig,
  previewToken: string | null,
  expiresAtMs: number,
  keepAlive?: <T>(work: Promise<T>) => Promise<T>,
): Promise<string | null> {
  if (!previewToken || !config.mediaFetch) return null;
  const work = (async () => {
    const response = await config.mediaFetch!(new Request(new URL(MEDIA_SHARE_PATH, request.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ previewToken, expiresAtMs }) }));
    if (!response.ok) throw new IdentityError(response.status === 401 ? 'INVALID_PASS' : response.status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
    const body = await response.json() as { grant?: unknown };
    if (body.grant !== null && typeof body.grant !== 'string') throw new IdentityError('IDENTITY_UNAVAILABLE');
    return body.grant;
  })();
  return keepAlive ? keepAlive(work) : work;
}

async function sharePreview(request: Request, config: IHostConfig, session: ISession, now = new Date(), keepAlive?: <T>(work: Promise<T>) => Promise<T>): Promise<Response> {
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  if (request.method !== 'POST') return jsonError(405, 'METHOD');
  if (!config.sessionSecret) return jsonError(501, 'NO_SESSION_KEY');
  let input: { previewToken?: unknown; previewOverride?: unknown; path?: unknown; hours?: unknown };
  try {
    input = (await request.json()) as typeof input;
  } catch {
    return answer(400, { error: { code: 'BAD_REQUEST', message: 'a JSON body with previewToken' } });
  }
  const { previewToken, previewOverride, path = '/', hours = SHARE_HOURS } = input;
  const look = previewOverride !== undefined;
  const override = look && previewOverride !== '' ? parsePreviewOverride(typeof previewOverride === 'string' ? previewOverride : null) : null;
  if (look && previewOverride !== '' && !override) return answer(400, { error: { code: 'BAD_REQUEST', message: 'previewOverride: palette.block:draft, comma-separated, or palette:draft — or "" for none yet' } });
  if (previewToken === undefined && look) {
    // a look at a page as it is live, some blocks from drafts
  } else if (typeof previewToken !== 'string' || !PREVIEW_TOKEN_RE.test(previewToken)) {
    return answer(400, { error: { code: 'BAD_REQUEST', message: 'previewToken: <page>.<draft>, prefab.<name>.<draft> or <page>.r<n>' } });
  }
  if (typeof path !== 'string' || !/^\/[^?#\s]*$/.test(path)) return answer(400, { error: { code: 'BAD_REQUEST', message: 'path: the page\'s address, from /' } });
  if (!Number.isInteger(hours) || (hours as number) < 1 || (hours as number) > SHARE_HOURS_MAX) return answer(400, { error: { code: 'BAD_REQUEST', message: `hours: 1 to ${SHARE_HOURS_MAX}` } });
  if (look && !mayHere(config, session.sub, 'code.edit')) return jsonError(403, 'NOT_ALLOWED');
  const url = new URL(path, request.url);
  // one key for whatever the link shows — a page's draft, a look with any drafts, or both
  const expiresAtMs = now.getTime() + (hours as number) * 3_600_000;
  let resource: Awaited<ReturnType<typeof checkedPreviewGrant>> = null;
  let mediaGrant: string | null = null;
  if (typeof previewToken === 'string') {
    resource = await checkedPreviewGrant(config, previewToken, expiresAtMs);
    if (!resource) return jsonError(404, 'NOT_FOUND');
    mediaGrant = await previewMediaGrant(request, config, previewToken, expiresAtMs, keepAlive);
  }
  const viewed = { previewToken: typeof previewToken === 'string' ? previewToken : null, override: look ? ANY_LOOK : null, resource: resource ?? null };
  if (viewed.previewToken) url.searchParams.set('previewToken', viewed.previewToken);
  if (look) url.searchParams.set(PREVIEW_OVERRIDE_PARAM, override?.key ?? '');
  url.searchParams.set(PREVIEW_GRANT_PARAM, await signViewGrant(session, url.hostname, viewed, config.sessionSecret, now, (hours as number) * 3600, mediaGrant));
  return answer(200, { url: url.toString(), expiresAt: new Date(expiresAtMs).toISOString() });
}

// OPENING A PREVIEW from the workbench (@mosetta/content/preview): a preview opens by its key
// alone, so the workbench's own previews (the canvas, a version opened in a tab) come through here —
// the editor signed in, the key made on the spot, and on to the preview's link with it, which the
// browser trades for a cookie as anybody's. The one place a preview meets an identity is where its
// key is made.
//
//   GET /__mosetta__/preview/open?previewToken=<page>.<draft>&path=/blog/x[&<the preview's own>…]
//   GET /__mosetta__/preview/open?previewOverride=<rules, or none>&path=/blog/x — a look at a page
//   → 302 /blog/x?previewToken=…&<the preview's own>…&previewGrant=…

/** how long a key the workbench opens a preview with holds — a tab left open, reloaded later */
const OPEN_HOURS = 12;

const page = (status: number, body: string): Response => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">${body}</body>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
);

async function openPreview(request: Request, config: IHostConfig, now = new Date(), keepAlive?: <T>(work: Promise<T>) => Promise<T>): Promise<Response> {
  if (request.method !== 'GET') return jsonError(405, 'METHOD');
  const url = new URL(request.url);
  const session = await callerOf(request, config);
  if (!session) {
    if (!config.identity) return jsonError(401, 'SIGN_IN_REQUIRED');
    const start = new URL('/__mosetta__/identity/start', url.origin);
    start.searchParams.set('return', url.toString());
    return new Response(null, { status: 302, headers: { location: start.toString(), 'cache-control': 'no-store' } });
  }
  if (!isMember(config, session.sub)) return page(403, `<p>${session.login.replace(/[&<>"]/g, '')} does not edit this site.</p><p>A preview opens by a link with its key — ask an editor for one.</p>`);
  if (!config.sessionSecret) return jsonError(501, 'NO_SESSION_KEY');
  const target = previewOpenTarget(url);
  if (!target) return jsonError(400, 'BAD_PREVIEW');
  const selected = target.searchParams.get('previewToken');
  const expiresAtMs = now.getTime() + OPEN_HOURS * 3_600_000;
  let resource: Awaited<ReturnType<typeof checkedPreviewGrant>> = null;
  let mediaGrant: string | null = null;
  if (selected) {
    resource = await checkedPreviewGrant(config, selected, expiresAtMs);
    if (!resource) return jsonError(404, 'NOT_FOUND');
    mediaGrant = await previewMediaGrant(request, config, selected, expiresAtMs, keepAlive);
  }
  const viewed = { previewToken: selected, override: target.searchParams.has(PREVIEW_OVERRIDE_PARAM) ? ANY_LOOK : null, resource: resource ?? null };
  if (viewed.override && !mayHere(config, session.sub, 'code.edit')) return jsonError(403, 'NOT_ALLOWED');
  target.searchParams.set(PREVIEW_GRANT_PARAM, await signViewGrant(session, url.hostname, viewed, config.sessionSecret, now, OPEN_HOURS * 3600, mediaGrant));
  return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

/** a shared preview's answer: kept by no cache, shown to no search engine */
function asShared(response: Response): Response {
  const shared = new Response(response.body, response);
  shared.headers.set('cache-control', 'no-store');
  shared.headers.set('x-robots-tag', 'noindex, nofollow');
  return shared;
}

/**
 * The distributions the project disconnected, named for the runner on every request (ADR-0059):
 * the registry's word, set only here — one arriving from outside is dropped.
 */
export function withDisabledDistributions(request: Request, namespaces: readonly string[]): Request {
  const headers = new Headers(request.headers);
  headers.delete(DISABLED_DISTRIBUTIONS_HEADER);
  if (namespaces.length) headers.set(DISABLED_DISTRIBUTIONS_HEADER, namespaces.join(','));
  return new Request(request, { headers });
}

/**
 * Whether the caller's server actions may read the blocks of the site's drafts (a call from a
 * draft's preview): its editors may, and whoever holds a view key's cookie for the preview the
 * call comes from. Said only here — one arriving from outside is dropped.
 */
export function withDraftAccess(request: Request, allowed: boolean): Request {
  const headers = new Headers(request.headers);
  headers.delete(DRAFT_ACCESS_HEADER);
  if (allowed) headers.set(DRAFT_ACCESS_HEADER, '1');
  return new Request(request, { headers });
}

/** Public callback routing metadata only; no credential, person assertion or HMAC key. */
export function withSite(request: Request, code?: ISiteCode | null): Request {
  const headers = new Headers(request.headers);
  headers.set(SITE_HEADER, encodeSite({ origin: new URL(request.url).origin, ...(code ? { code } : {}) }));
  return new Request(request, { headers });
}

/** the most a visitor may send to a server action — a form, not an upload */
export const VISITOR_BODY_MAX = 64 * 1024;

const ACTION_PATH_RE = /^\/api\/server-action\/([A-Za-z0-9_.-]+)\//;

/** a body read up to `max` bytes; null — it is larger (a request need not say its length: HTTP/2 does not) */
async function boundedBody(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(read.value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.byteLength;
  }
  return whole;
}

/**
 * A visitor's call kept within bounds before it costs anything: how often one address may call one
 * module — a server action is an address anybody may call, spam included — and a form's size.
 * Within them, the request goes on with its body read.
 */
async function visitorBounds(request: Request, config: IHostConfig): Promise<Response | Request> {
  const json = (status: number, code: string, message: string, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
  const tooLarge = () => json(413, 'TOO_LARGE', `a visitor sends at most ${VISITOR_BODY_MAX} bytes`);
  if (Number(request.headers.get('content-length') ?? 0) > VISITOR_BODY_MAX) return tooLarge();
  const limiter = config.publicActions;
  if (limiter) {
    const url = new URL(request.url);
    const module = ACTION_PATH_RE.exec(url.pathname)?.[1] ?? 'unknown';
    const address = config.clientIp?.(request) ?? 'unknown';
    const { success } = await limiter.limit({ key: `${url.host}|${module}|${address}` });
    if (!success) return json(429, 'RATE_LIMITED', 'too many calls from this address — try again in a minute', { 'retry-after': '60' });
  }
  if (request.method === 'GET' || request.method === 'HEAD') return request;
  const body = await boundedBody(request, VISITOR_BODY_MAX);
  return body ? new Request(request, { body }) : tooLarge();
}

/** Human access only. Technical service connections are handled by the separate serviceCall port. */
export function editorsOrGranted(request: Request, config: IHostConfig, _door: string, answer: (session: IHostSession) => Promise<Response>): Promise<Response> {
  return editorsOnly(request, config, answer);
}

/**
 * Serving one project: the host's own doors, then the extension's (the platform's routes) where
 * there is one, then the gate and the runner.
 */
async function serveHostRequest<C extends IHostConfig>(request: Request, config: C, runner: FactoryGate, ctx: IHostContext | undefined, extension: IHostExtension<C> | null): Promise<Response> {
  // The identity adapter already captured the event's original credential. External routing words
  // are gone before FactoryGate can select a service hand-over or trust a given block.
  request = stripHostRouting(request);
  const url = new URL(request.url);
  const { pathname } = url;

  const waitUntil = ctx?.waitUntil ? (work: Promise<unknown>) => ctx.waitUntil!(work) : undefined;
  // Keep in-flight DO/R2 mutations alive through completion or cleanup even if the browser
  // navigates away and aborts the HTTP connection mid-request.
  const keepAlive = <T>(work: Promise<T>): Promise<T> => {
    waitUntil?.(work.then(() => undefined, () => undefined));
    return work;
  };

  if (pathname === PROJECT_MEMORY_PATH) {
    return config.projectMemoryCommands ? keepAlive(config.projectMemoryCommands(request)) : jsonError(501, 'PROJECT_MEMORY_AUTHORITY_UNAVAILABLE');
  }

  if (pathname === SITE_ICON_COMMAND_PATH) return config.siteIcon ? keepAlive(config.siteIcon(request)) : jsonError(503, 'ICON_AUTHORITY_UNAVAILABLE');

  if (pathname === CONTENT_COMMAND_PATH) {
    return config.contentCommands ? keepAlive(config.contentCommands(request)) : jsonError(501, 'CONTENT_AUTHORITY_UNAVAILABLE');
  }

  const execution: TRequestExecution = async (selected, target) => {
    try {
      const personal = await config.personalExecution?.(selected, target);
      if (personal) return personal;
      const platform = await config.platformExecution?.(selected, target);
      if (platform) return platform;
      if (new URL(selected.url).pathname.startsWith('/api/server-action/')) {
        const verdict = await gateKeeper(selected, config);
        if (verdict.response) return verdict.response;
        if (verdict.visitor) {
          const bounded = await visitorBounds(selected, config);
          if (bounded instanceof Response) return bounded;
          selected = bounded;
        }
      }
      const identified = config.identity ? await config.identity.inward(selected) : withIdentity(selected, null);
      const carried = parseCaller(identified.headers.get(IDENTITY_HEADER));
      const current = carried ? await boundedHostConfig(config) : config;
      const blockOrigin = selected.headers.get(BLOCK_ORIGIN_HEADER);
      const preview = blockOrigin ? new URLSearchParams(blockOrigin).get('preview') : null;
      const draftAccess = Boolean(await config.preview?.held())
        || Boolean(typeof carried?.id === 'string' && preview && await readablePreview(current, preview));
      const inward = withSite(withDraftAccess(identified, draftAccess), config.siteCode);
      return config.execution ? await config.execution(inward, target) : { request: inward };
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status, headers: { 'cache-control': 'no-store' } });
    }
  };
  // A cached WorkerCode has no request-created globalOutbound. Privileged callbacks use only
  // fresh execution.callerOutbound; ordinary global fetch remains the runtime's network fetch.
  const run = async (inward: Request, executionOverride?: TRequestExecution) => runner.fetch(inward, undefined, hostGrantThrough(ctx, undefined, await config.preview?.held() ?? undefined), waitUntil,
    secretsThrough(ctx, config.projectId), undefined, undefined, config.projectId ? config.databaseGrant?.(config.projectId, ctx) : undefined, executionOverride ?? execution);
  if (config.serviceCall && (hostNeedsEditors(pathname) || pathname === INSTALLATIONS_PATH
    || pathname.startsWith(INSTALLATIONS_PATH + '/') || pathname.startsWith('/api/server-action/'))) {
    const served = await config.serviceCall(request, run);
    if (served) return served;
  }
  if (hostMediaPath(pathname)) {
    if (request.method !== 'GET' && request.method !== 'HEAD' && crossOrigin(request)) return jsonError(403, 'CROSS_ORIGIN');
    if (!config.mediaFetch) return jsonError(503, 'MEDIA_AUTHORITY_UNAVAILABLE');
    return request.method !== 'GET' && request.method !== 'HEAD' ? keepAlive(config.mediaFetch(request)) : config.mediaFetch(request);
  }
  if (hostNeedsEditors(pathname) || extension?.needsEditors(pathname)) config = await boundedHostConfig(config);
  request = ProjectAccess.withContext(request, { projectId: config.projectId ?? 'site', scopeIds: config.scopeIds ?? ['common'] });
  if (pathname === PROJECT_PATH && request.method === 'GET') return describeProject(request, config, extension);
  if (pathname === TRANSLATE_PATH) return editorsOnly(request, config, () => handleTranslate(request, config.translator));
  if (pathname === PREVIEW_SHARE_PATH) return editorsOnly(request, config, (session) => sharePreview(request, config, session, new Date(), keepAlive));
  if (pathname === PREVIEW_OPEN_PATH) return openPreview(request, config, new Date(), keepAlive);
  if (pathname === PREVIEW_DRAFTS_PATH) return serveDrafts(request, config.providers, config.sessionSecret);

  if (pathname === SERVICES_PATH || pathname === INSTALLATIONS_PATH || pathname.startsWith(INSTALLATIONS_PATH + '/')) return jsonError(501, 'SERVICE_PORT_UNAVAILABLE');
  if (pathname === SECRETS_PATH) {
    return editorsOnly(request, config, (session) => handleHostSecrets(request, session, config.secrets, config.projectId, mayHere(config, session.sub, 'secrets.manage')));
  }
  if (pathname === TELEMETRY_PATH || pathname.startsWith(`${TELEMETRY_PATH}/`)) {
    return editorsOnly(request, config, () => handleHostTelemetry(
      request,
      config.projectId ?? HOST_PROJECT,
      config.telemetry?.reader,
      {
        providers: config.providers,
        disabledDistributions: config.disabledDistributions,
        fetchImpl: config.siteFetch ?? undefined,
        sink: config.telemetry?.sink,
      },
    ));
  }
  if (extension) {
    const answered = await extension.serve(request, config, ctx, (inner) => serveHostRequest(inner, config, runner, ctx, extension));
    if (answered) return answered;
  }
  const traded = await tradeViewLink(request, config);
  if (traded) return traded;
  const previewToken = request.method === 'GET' || request.method === 'HEAD' ? url.searchParams.get('previewToken') : null;
  if (previewToken !== null && (!(await holdsPreview(request, previewToken, config.sessionSecret)) || !await config.preview?.held())) {
    return page(403, '<p>This preview opens by its link.</p><p>Ask whoever sent it for the whole link.</p>');
  }
  const telemetryHost = config.telemetry && !isEditingSurface(url, config) && !pathname.startsWith('/__mosetta__/')
    ? config.telemetry
    : null;
  const projectId = config.projectId ?? HOST_PROJECT;
  const trace = telemetryHost
    ? new RequestTrace({
      projectId,
      traceId: request.headers.get(TRACE_ID_HEADER) || undefined,
      host: url.host,
      path: url.pathname + url.search,
      stage: 'edge',
    })
    : null;
  if (trace && telemetryHost) {
    const ip = config.clientIp?.(request) ?? '';
    const ua = request.headers.get('user-agent') ?? '';
    if (telemetryHost.tokenSecret) {
      const vh = await dailyVisitorHash(telemetryHost.tokenSecret, projectId, ip, ua).catch(() => '');
      if (vh) trace.enrich({ visitorHash: vh });
    }
    trace.step('request.start', 'edge', { attrs: { method: request.method } });
  }
  const finishTrace = (statusCode: number): void => {
    if (!trace || !telemetryHost) return;
    trace.finish(telemetryHost.sink, statusCode);
    const flushed = telemetryHost.sink.flush?.();
    if (flushed) waitUntil?.(flushed.catch(() => undefined));
    if (telemetryHost.reader?.syncSchema && !hasSyncedProjectSchema(projectId)) {
      const synced = syncProjectTelemetrySchema(projectId, telemetryHost.reader, {
        providers: config.providers,
        disabledDistributions: config.disabledDistributions,
        fetchImpl: config.siteFetch ?? undefined,
      });
      waitUntil?.(synced.catch(() => undefined));
    }
  };
  const factoryTelemetry: IFactoryTelemetry | undefined = trace && telemetryHost
    ? {
      trace,
      ...(telemetryHost.tokenSecret ? {
        clientConfigFor: async ({ route, pageId }) => {
          const ingestUrl = telemetryHost.browserIngestUrl || TELEMETRY_BEACON_PATH;
          const ingestToken = await signIngestToken({
            projectId,
            traceId: trace.traceId,
            route,
            pageId,
            visitorHash: trace.currentContext.visitorHash,
            exp: Math.floor(Date.now() / 1000) + 1800,
          }, telemetryHost.tokenSecret!);
          return {
            ingestUrl,
            ingestToken,
            traceId: trace.traceId,
            projectId,
            route,
            pageId,
          };
        },
      } : {}),
    }
    : undefined;
  const gate = await gateKeeper(request, config, { routedAction: true });
  if (gate.response) {
    trace?.step('request.blocked', 'gate', { statusCode: gate.response.status, level: gate.response.status >= 500 ? 'error' : 'warn' });
    finishTrace(gate.response.status);
    return gate.response;
  }
  let admitted = request;
  if (gate.visitor) {
    const bounded = await visitorBounds(request, config);
    if (bounded instanceof Response) {
      trace?.step('request.rate_limited', 'gate', { statusCode: bounded.status, level: 'warn' });
      finishTrace(bounded.status);
      return bounded;
    }
    admitted = bounded;
  } else if (request.method === 'GET' && isEditingSurface(url, config) && config.serviceCall && config.defaultServices?.length) {
    // Ensure platform default services (e.g. assistant) connect before the workbench HTML spawns
    // parallel server actions (listPages, readNotes) that would otherwise race source_generation + 1.
    try {
      const defaultsRes = await config.serviceCall(
        new Request(new URL(SERVICES_PATH, url.origin), { method: 'GET', headers: request.headers }),
        run,
        { defaultsBootstrap: true },
      );
      await defaultsRes?.body?.cancel();
    } catch {
      // Best-effort: workbench HTML must still render even if a default service publisher is unavailable.
    }
  }
  trace?.step('request.passed', 'gate');
  const look = await lookOf(request, config.sessionSecret);
  if (look.response) {
    finishTrace(look.response.status);
    return look.response;
  }
  const inward = withDefaultIcon(withLook(withDraftAccess(withDisabledDistributions(
    withPublicOrigin(ProjectAccess.withContext(withIdentity(admitted, null), { projectId: config.projectId ?? 'site', scopeIds: config.scopeIds ?? ['common'] }), config.publicOrigin), config.disabledDistributions ?? []), Boolean(await config.preview?.held())), look.key));
  const runWork = runner.fetch(inward, undefined, hostGrantThrough(ctx, undefined, await config.preview?.held() ?? undefined), waitUntil,
    secretsThrough(ctx, config.projectId), undefined, undefined, config.projectId ? config.databaseGrant?.(config.projectId, ctx) : undefined, execution, factoryTelemetry);
  const response = await (request.method === 'POST' && pathname.startsWith('/api/server-action/') && config.platformExecution ? keepAlive(runWork) : runWork);
  const answered = previewToken !== null ? asShared(response) : response;
  finishTrace(answered.status);
  return look.on ? asLooked(request, answered, !isEditingSurface(url, config)) : answered;
}

export async function serveHost<C extends IHostConfig>(request: Request, config: C, runner: FactoryGate, ctx: IHostContext | undefined, extension: IHostExtension<C> | null = null): Promise<Response> {
  try {
    return await serveHostRequest(request, config, runner, ctx, extension);
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error;
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers: { 'cache-control': 'no-store' } });
  }
}
