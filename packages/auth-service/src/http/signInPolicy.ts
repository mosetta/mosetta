export interface IE2eSignInConfig {
  readonly secret: string;
  readonly allowlist: ReadonlySet<string>;
  readonly audience: string;
  readonly issuer: string;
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
