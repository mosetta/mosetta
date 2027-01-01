// Strict origin and confirmation-proof validation for cross-site service handshakes (SSRF defense).
import { ExternalTileHostPolicy } from '@mosetta/host-platform/palettes';
import { PROOF_MAX_LENGTH, PROOF_PREFIX } from './protocolTypes';

const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;
const PROOF_RE = /^msp_[A-Za-z0-9._~-]+$/;

export interface IServiceOriginValidationOptions {
  /** Allow loopback `http://` origins (strictly when the hosting site itself runs on loopback). */
  readonly allowLoopback?: boolean;
}

/** True when `url` itself is a local loopback HTTP host (dev / pure-Node test cluster). */
export function isLoopbackOrigin(url: URL): boolean {
  return url.protocol === 'http:' && ExternalTileHostPolicy.isLoopbackHost(url.hostname);
}

/**
 * Validates an external consumer or publisher origin against SSRF targets, invalid ports,
 * non-canonical forms, and private/internal hostnames.
 */
export function isValidServiceOrigin(
  value: unknown,
  options?: IServiceOriginValidationOptions,
): value is string {
  if (typeof value !== 'string' || !ORIGIN_RE.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // safe: malformed origin or out-of-range port (> 65535) fails closed
    return false;
  }
  if (parsed.origin !== value || parsed.username || parsed.password) return false;
  if (options?.allowLoopback === true && isLoopbackOrigin(parsed)) return true;
  return parsed.protocol === 'https:' && !ExternalTileHostPolicy.isPrivateHost(parsed.hostname);
}

/** Validates the syntactic shape and length bound of a consumer confirmation proof (`msp_*`). */
export function isValidServiceProof(value: unknown): value is string {
  return typeof value === 'string'
    && value.startsWith(PROOF_PREFIX)
    && value.length > PROOF_PREFIX.length
    && value.length <= PROOF_MAX_LENGTH
    && PROOF_RE.test(value);
}
