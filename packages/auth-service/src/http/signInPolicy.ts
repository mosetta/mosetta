import type { E2ePool } from './e2ePool';

export interface IE2eSignInConfig {
  readonly secret: string;
  readonly allowlist: ReadonlySet<string>;
  readonly audience: string;
  readonly issuer: string;
  readonly pool?: E2ePool;
}

export const E2E_SECRET_MIN_LEN = 32;
const textEncoder = new TextEncoder();

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** Builds fail-closed stage-only E2E sign-in config (undefined on prod or missing secret). */
export function resolveE2eSignInConfig(input: {
  readonly secret: string | undefined;
  readonly allowlist: string | undefined;
  readonly audience: string;
  readonly issuer: string;
}): IE2eSignInConfig | undefined {
  const trimmed = input.secret?.trim() ?? '';
  if (trimmed.length < E2E_SECRET_MIN_LEN || input.audience === 'mosetta:prod') return undefined;
  const allowlist = new Set(
    (input.allowlist ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).slice(0, 64),
  );
  return { secret: trimmed, allowlist, audience: input.audience, issuer: input.issuer };
}

/** Parses optional comma-separated OIDC email allowlist (undefined when unset or empty). */
export function parseOidcSignInAllowlist(raw: string | undefined): ReadonlySet<string> | undefined {
  if (!raw) return undefined;
  const emails = new Set(
    raw.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean).slice(0, 256),
  );
  return emails.size > 0 ? emails : undefined;
}

/** Parses optional comma-separated OIDC subjects or person IDs granted 365-day browser sessions. */
export function parseLongSessionSubjects(raw: string | undefined): ReadonlySet<string> | undefined {
  if (!raw) return undefined;
  const subjects = new Set(raw.split(',').map((entry) => entry.trim()).filter(Boolean).slice(0, 32));
  return subjects.size > 0 ? subjects : undefined;
}

export function isPoolStage(config: IE2eSignInConfig, origin: string): boolean {
  if (!config.allowlist.has('testowner@mosetta.dev') || !config.allowlist.has('testeditor@mosetta.dev')) return false;
  if (origin === 'https://auth.mosetta.dev') return config.audience === 'mosetta:stage';
  return origin === 'https://auth.mosetta.link' && (config.audience === 'mosetta:vps' || config.audience === 'mosetta:stage');
}

export async function parseE2eBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await request.json();
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  } catch {
    // safe: invalid JSON cannot trigger acquisition or maintenance.
    return null;
  }
}

/** Invokes optional upstream session revocation best-effort without breaking local logout. */
export async function invokeUpstreamRevoke(
  revokeUpstream: ((personId: string) => Promise<void>) | undefined,
  personId: string | null | undefined,
): Promise<void> {
  if (!revokeUpstream || !personId) return;
  try {
    await revokeUpstream(personId);
  } catch {
    // safe: upstream revocation is best-effort after local session revocation succeeds
  }
}
