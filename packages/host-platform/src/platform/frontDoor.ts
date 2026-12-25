import { TELEMETRY_BEACON_PATH } from '../host/hostTelemetry';
import type { IHttpFetcher } from '../internal/internalAuth';

/** Public landing/front routing contains no asserted identity or caller credential. */
export interface IFrontDoor {
  readonly host: string;
  readonly cabinetOrigin: string;
  readonly landing: { readonly host: string; readonly platform: IHttpFetcher } | null;
}

export interface ISiteFront {
  readonly site: string;
  readonly platform: IHttpFetcher;
}

/** Private selected-pass transport. The front chooses the configured target, never the browser. */
export type TSiteForward = (target: Request, send: (request: Request) => Promise<Response>) => Promise<Response>;
const HOST_RE = /^[a-z0-9.-]+$/;
// The dashboard and its backing project can share one origin. For the editor
// the shared project owns authentication, palette policy and content. Never
// pass credentials through this path when the front aliases another host.
const PROJECT_EDITOR_PATH = /^\/(?:workbench(?:\/|$)|__mosetta__\/(?:distributions(?:\/|$)|content\/commands$))/;
const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
const CABINET_PATH_RE = /^\/(?:workbench|sites|tokens|cli|start)(?:\/|$)|^\/__mosetta__\//;
export const SITE_WORD_RE = /^\/__mosetta__\/sites\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/(secrets|site-export|site-import|domains|dev-twin(?:\/code\/[A-Za-z0-9_@.+/-]+)?)$/;
const moved = (location: string, status: number): Response => new Response(null, { status, headers: { location, 'cache-control': 'no-store' } });

export function frontDoorOf(
  ...args: [hostName: string, cabinetOrigin: string, landingHost?: string, platform?: IHttpFetcher | null]
): IFrontDoor | null {
  const [hostName, cabinetOrigin, landingHost = '', platform = null] = args;
  const host = hostName.trim().toLowerCase();
  if (!host || !HOST_RE.test(host) || !cabinetOrigin) return null;
  const landing = landingHost.trim().toLowerCase();
  return { host, cabinetOrigin, landing: landing && HOST_RE.test(landing) && platform ? { host: landing, platform } : null };
}

export function siteFrontOf(siteHost: string, platform: IHttpFetcher | null): ISiteFront | null {
  const site = siteHost.trim().toLowerCase();
  return site && HOST_RE.test(site) && platform ? { site, platform } : null;
}

async function resourceHere(answer: Response, siteOrigin: string, doorOrigin: string): Promise<Response> {
  if (answer.status !== 200 || !(answer.headers.get('content-type') ?? '').includes('application/json')) return answer;
  const text = await answer.text();
  let metadata: { resource?: unknown } | null = null;
  try {
    metadata = JSON.parse(text) as { resource?: unknown } | null;
  } catch {
    // fallback: non-JSON body is passed through untouched
  }
  const headers = new Headers(answer.headers);
  headers.delete('content-length');
  if (!metadata || typeof metadata.resource !== 'string' || !metadata.resource.startsWith(`${siteOrigin}/`)) return new Response(text, { status: answer.status, headers });
  return new Response(JSON.stringify({ ...metadata, resource: `${doorOrigin}${metadata.resource.slice(siteOrigin.length)}` }), { status: answer.status, headers });
}

interface IForwardToSiteOptions {
  readonly request: Request;
  readonly siteHost: string;
  readonly through: IHttpFetcher;
  readonly forward?: TSiteForward;
  readonly path?: string;
}

async function forwardToSite(options: IForwardToSiteOptions): Promise<Response> {
  const { request, siteHost, through, forward, path } = options;
  const url = new URL(request.url);
  const inner = new URL(url);
  inner.protocol = 'https:';
  inner.host = siteHost;
  if (path) inner.pathname = path;
  const headers = new Headers(request.headers);
  for (const name of ['cookie', 'authorization', 'x-mosetta-vouched', 'x-mosetta-identity',
    'x-mosetta-service-call', 'x-mosetta-block-given', 'x-mosetta-site', 'x-mosetta-project-access']) headers.delete(name);
  if (headers.get('origin') === url.origin) headers.set('origin', inner.origin);
  const referer = headers.get('referer');
  if (referer?.startsWith(url.origin + '/')) headers.set('referer', inner.origin + referer.slice(url.origin.length));
  const target = new Request(inner, {
    method: request.method,
    headers,
    body: request.body,
    redirect: 'manual',
    ...(request.body ? { duplex: 'half' } : {}),
  });
  const send = (asked: Request): Promise<Response> => through.fetch(asked);
  const answer = forward ? await forward(target, send) : await send(target);
  if (url.pathname.startsWith(PROTECTED_RESOURCE_PATH)) return resourceHere(answer, inner.origin, url.origin);
  const location = answer.headers.get('location');
  const signIn = answer.headers.get('www-authenticate');
  if (!location && !signIn?.includes(inner.origin)) return answer;
  const rewritten = new Response(answer.body, answer);
  if (location) {
    const to = new URL(location, inner);
    if (to.host === siteHost) {
      to.protocol = url.protocol;
      to.host = url.host;
      rewritten.headers.set('location', to.toString());
    }
  }
  if (signIn) rewritten.headers.set('www-authenticate', signIn.replaceAll(`"${inner.origin}${PROTECTED_RESOURCE_PATH}`, `"${url.origin}${PROTECTED_RESOURCE_PATH}`));
  return rewritten;
}

export async function serveFrontDoor(request: Request, door: IFrontDoor): Promise<Response> {
  const url = new URL(request.url);
  const cabinet = door.cabinetOrigin + url.pathname + url.search;
  // A page posts its batch to the origin that served it. Redirecting drops the browser's beacon.
  if (door.landing && url.pathname === TELEMETRY_BEACON_PATH) {
    return forwardToSite({ request, siteHost: door.landing.host, through: door.landing.platform });
  }
  if (CABINET_PATH_RE.test(url.pathname)) return moved(cabinet, 308);
  return door.landing ? forwardToSite({ request, siteHost: door.landing.host, through: door.landing.platform }) : moved(cabinet, 302);
}

/** Public page proxying is anonymous. Only the selected action/host door uses a trusted pass. */
export async function serveSiteFront(
  ...args: [request: Request, front: ISiteFront, own: (request: Request) => Promise<Response>, forward?: TSiteForward]
): Promise<Response> {
  const [request, front, own, forward] = args;
  const url = new URL(request.url);
  if (url.host === front.site && PROJECT_EDITOR_PATH.test(url.pathname)) return front.platform.fetch(request);
  const word = SITE_WORD_RE.exec(url.pathname);
  if (word) {
    const origin = request.headers.get('origin');
    const firstParty = origin === url.origin || origin === null && request.headers.get('sec-fetch-site') === 'same-origin';
    if (!request.headers.has('authorization') && !['GET', 'HEAD'].includes(request.method) && !firstParty) {
      return Response.json({ error: { code: 'CROSS_ORIGIN', message: 'Change this project from its own host.' } }, { status: 403 });
    }
    const domain = front.site.split('.').slice(1).join('.');
    return forwardToSite({ request, siteHost: word[1] + '.' + domain, through: front.platform, forward, path: '/__mosetta__/' + word[2] });
  }
  if (url.pathname !== TELEMETRY_BEACON_PATH && url.pathname.startsWith('/__mosetta__/')) return own(request);
  if (url.host !== front.site && (url.pathname === '/workbench' || url.pathname.startsWith('/workbench/'))) return moved('https://' + front.site + url.pathname + url.search, 308);
  return forwardToSite({
    request,
    siteHost: front.site,
    through: front.platform,
    forward: url.pathname.startsWith('/api/server-action/') ? forward : undefined,
  });
}
