// AN INSTALLATION CLOSED TO A LIST OF ADDRESSES. Stage checks the network boundary before
// handling identity or application requests: only the listed clients are served, everyone else gets a 403. The
// client's address is Cloudflare's own header (`CF-Connecting-IP`), which no client can set. The
// list is the installation's secret `ALLOWED_IPS` — comma-separated addresses or CIDR ranges,
// IPv4 and IPv6; without it nothing is closed.

import { Errors } from '@mosetta/core';
import { HostPlatformConfigError } from '../errors';

interface IRange {
  readonly v6: boolean;
  readonly base: bigint;
  readonly bits: number;
}

const V4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function v4(text: string): bigint | null {
  const m = V4_RE.exec(text);
  if (!m) return null;
  let value = 0n;
  for (const part of m.slice(1)) {
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function v6(text: string): bigint | null {
  const address = text.split('%')[0].toLowerCase();
  if (!/^[0-9a-f:]+$/.test(address) || address.split('::').length > 2) return null;
  const [head, tail] = address.includes('::') ? address.split('::') : [address, null];
  const groups = (part: string): string[] => (part ? part.split(':') : []);
  const front = groups(head);
  const back = tail === null ? [] : groups(tail);
  const missing = 8 - front.length - back.length;
  if (tail === null ? front.length !== 8 : missing < 1) return null;
  const all = [...front, ...Array<string>(tail === null ? 0 : missing).fill('0'), ...back];
  let value = 0n;
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function parse(text: string): { v6: boolean; value: bigint } | null {
  const four = v4(text);
  if (four !== null) return { v6: false, value: four };
  const six = v6(text);
  return six === null ? null : { v6: true, value: six };
}

function range(entry: string): IRange | null {
  const [address, prefix] = entry.trim().split('/');
  const parsed = parse(address);
  if (!parsed) return null;
  const width = parsed.v6 ? 128 : 32;
  const bits = prefix === undefined ? width : Number(prefix);
  if (!Number.isInteger(bits) || bits < 0 || bits > width) return null;
  const shift = BigInt(width - bits);
  return { v6: parsed.v6, base: (parsed.value >> shift) << shift, bits };
}

/** the allow list of an installation; null — no list, nothing closed. A malformed entry is a configuration error */
export function parseAllowList(raw: string | undefined): readonly IRange[] | null {
  const entries = (raw ?? '').split(',').map((e) => e.trim()).filter(Boolean);
  if (!entries.length) return null;
  return entries.map((entry) => {
    const parsed = range(entry);
    if (!parsed) throw new HostPlatformConfigError(`ALLOWED_IPS: "${entry}" is neither an address nor a CIDR range`);
    return parsed;
  });
}

/** whether a client address falls into one of the ranges */
export function addressAllowed(ip: string, list: readonly IRange[]): boolean {
  const parsed = parse(ip.trim());
  if (!parsed) return false;
  return list.some((r) => {
    if (r.v6 !== parsed.v6) return false;
    const shift = BigInt((r.v6 ? 128 : 32) - r.bits);
    return (parsed.value >> shift) << shift === r.base;
  });
}

const closed = (status: number, body: string) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

/**
 * The answer for a request this installation does not serve — null lets it through. No list → open.
 * A list the installation cannot read closes everything: a mistake must not open a test site.
 */
export function closedTo(
  request: Request,
  raw: string | undefined,
  clientIp?: (request: Request) => string | undefined,
): Response | null {
  let list: readonly IRange[] | null;
  try {
    list = parseAllowList(raw);
  } catch (caught) {
    return closed(500, `mosetta: ${Errors.toError(caught).message}`);
  }
  if (!list) return null;
  const ip = (clientIp ? clientIp(request) : request.headers.get('cf-connecting-ip')) ?? '';
  return addressAllowed(ip, list) ? null : closed(403, 'This installation is closed to your address.');
}
