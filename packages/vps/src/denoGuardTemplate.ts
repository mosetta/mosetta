import { EGRESS_HOST, fetchThroughGateway } from './publicFetch';
import {
  VPS_CAPABILITY_PATH,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_TOKEN_HEADER,
} from './edgeRuntimeTypes';

export interface IDenoGuardTemplateOptions {
  readonly capHost?: string;
  readonly capPort: number;
  readonly publicReadOrigins: readonly string[];
  readonly publicReadToken: string;
}

function renderGuardBlockersSnippet(): string {
  return `function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isBlockedInternalUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;

  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const ipv6 = rawHost.slice(1, -1);
    if (ipv6 === '::' || ipv6 === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/i.test(ipv6) || /^f[cd][0-9a-f]{2}:/i.test(ipv6)) return true;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedDot = /^::ffff:(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(ipv6);
    if (mappedDot) {
      return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
    }
    if (/^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6)) return true;
    return false;
  }

  const host = rawHost.replace(/\\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.docker.internal')) return true;
  if (!host.includes('.')) return true;

  const ipv4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}`;
}

/** Renders the `__mosetta_guard.ts` module loaded first by every user isolate to lock `globalThis.fetch`. */
export function renderDenoGuardSource(options: IDenoGuardTemplateOptions): string {
  const capEndpoint = `http://${options.capHost ?? EGRESS_HOST}:${options.capPort}${VPS_CAPABILITY_PATH}`;
  return `const rawFetch = globalThis.fetch.bind(globalThis);
const CAP_URL = ${JSON.stringify(capEndpoint)};
const PUBLIC_FETCH_URL = ${JSON.stringify(new URL('/fetch', capEndpoint).href)};
const publicFetch = ${fetchThroughGateway.toString()};
const PUBLIC_READ_ORIGINS = new Set<string>(${JSON.stringify(options.publicReadOrigins)});
const PUBLIC_READ_TOKEN = ${JSON.stringify(options.publicReadToken)};

${renderGuardBlockersSnippet()}

function isPublicReadOriginUrl(rawUrl: string): boolean {
  if (PUBLIC_READ_ORIGINS.size === 0) return false;
  try {
    const parsed = new URL(rawUrl);
    return PUBLIC_READ_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const rawUrl = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
  const method = ((init?.method ?? (input instanceof Request ? input.method : undefined)) || 'GET').toUpperCase();
  if ((method === 'GET' || method === 'HEAD') && isPublicReadOriginUrl(rawUrl)) {
    const capHeaders = new Headers();
    capHeaders.set(${JSON.stringify(VPS_CAP_TOKEN_HEADER)}, PUBLIC_READ_TOKEN);
    capHeaders.set(${JSON.stringify(VPS_CAP_OP_HEADER)}, 'public-read');
    capHeaders.set(${JSON.stringify(VPS_CAP_FETCH_METHOD_HEADER)}, method);
    capHeaders.set(${JSON.stringify(VPS_CAP_FETCH_URL_HEADER)}, rawUrl);
    return rawFetch(CAP_URL, { method: 'POST', headers: capHeaders });
  }
  if (isBlockedInternalUrl(rawUrl)) {
    return Promise.reject(new globalThis.TypeError('Blocked internal network fetch: ' + rawUrl));
  }
  return publicFetch(rawFetch, PUBLIC_FETCH_URL, new Request(input, init));
}

Object.defineProperty(globalThis, 'fetch', {
  value: guardedFetch,
  writable: false,
  configurable: false,
});

export function capFetch(init?: RequestInit): Promise<Response> {
  return rawFetch(CAP_URL, init);
}
`;
}
