import { parsePattern } from '@mosetta/core/internal';
import { HostPlatformError } from '../../errors';

export const RESERVED_ROUTE_CODE = 'RESERVED_ROUTE';
export const RESERVED_ROUTE_MESSAGE = 'Routes "/mcp" and "/mcp/*" are reserved for the built-in site MCP server';

/** Raised when a caller attempts to create, rename, move, or publish a page/endpoint onto a reserved site route. */
export class ReservedRouteError extends HostPlatformError {
  readonly code = RESERVED_ROUTE_CODE;

  constructor(pattern?: string) {
    super({
      appErrorType: RESERVED_ROUTE_CODE,
      message: pattern
        ? `Route "${pattern}" is reserved for the built-in site MCP server`
        : RESERVED_ROUTE_MESSAGE,
      status: 400,
      exposure: 'public',
    });
  }
}

/** Returns true when `pattern` targets `/mcp` or any subpath `/mcp/*` (case-insensitive, ignoring query/hash). */
export function isReservedSiteRoute(pattern: unknown): boolean {
  if (typeof pattern !== 'string') return false;
  const rawPath = pattern.split(/[?#]/, 1)[0].trim().toLowerCase();
  if (rawPath === '/mcp' || rawPath.startsWith('/mcp/')) return true;
  try {
    const parsed = parsePattern(pattern);
    const first = parsed.segments[0];
    return first?.kind === 'literal' && first.text.toLowerCase() === 'mcp';
  } catch {
    // safe: malformed patterns are rejected by route/document schema validation elsewhere
    return false;
  }
}

/** Rejects page or custom endpoint patterns targeting `/mcp` or `/mcp/*` with 400 RESERVED_ROUTE. */
export function assertNotReservedSiteRoute(pattern: unknown): void {
  if (isReservedSiteRoute(pattern)) {
    throw new ReservedRouteError(typeof pattern === 'string' ? pattern : undefined);
  }
}
