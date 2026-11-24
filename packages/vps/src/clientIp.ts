/** Default header name used to propagate verified client IPs across internal VPS loopback calls. */
export const VPS_CLIENT_IP_HEADER = 'x-real-ip';

/**
 * Extracts the client IP address set by a reverse proxy such as Caddy.
 * Prefers `x-real-ip`, falls back to the first address in `x-forwarded-for`, and finally `'127.0.0.1'`.
 */
export function caddyClientIp(request: Request): string {
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return '127.0.0.1';
}
