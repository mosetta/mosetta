function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isBlockedIpv6Literal(ipv6: string): boolean {
  if (ipv6 === '::' || ipv6 === '::1') return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ipv6) || /^f[cd][0-9a-f]{2}:/i.test(ipv6)) return true;
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
  }
  const mappedDot = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv6);
  if (mappedDot) {
    return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
  }
  return /^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6);
}

function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost.replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.docker.internal')) return true;
  if (!host.includes('.')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return ipv4 ? isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2])) : false;
}

/**
 * Returns `true` when `rawUrl` targets a non-HTTP(S) scheme, loopback, RFC 1918 private network,
 * link-local / cloud metadata address, IPv6 ULA/link-local/loopback, single-label Docker service
 * hostname, or `*.internal` / `*.local` / `*.localhost` / `*.docker.internal` domain.
 */
export function isBlockedInternalUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // fallback: unparseable URLs are treated as blocked
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    return isBlockedIpv6Literal(rawHost.slice(1, -1));
  }
  return isBlockedHostname(rawHost);
}
