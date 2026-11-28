import { Errors } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import type { IOidcIdentity } from '@mosetta/identity';
import type { IIdentityBootstrapReference } from '@mosetta/tenancy';
import { AuthConfigError, AuthErrorBoundary, AuthProviderError } from '../errors';
import type { IVerifiedProviderIdentities } from './verifiedPeople';

const WORKOS_API_BASE = 'https://api.workos.com/user_management';
const WORKOS_USER_PATTERN = /^user_[A-Za-z0-9]{1,128}$/;
const WORKOS_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const GITHUB_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const GITHUB_PROVIDERS = new Set(['GitHubOAuth', 'GithubOAuth']);
const MAX_RESPONSE_BYTES = 262_144;

function isValidApiKey(apiKey: string | undefined): apiKey is string {
  if (!apiKey || apiKey.length > 16_384) return false;
  return ![...apiKey].some((character) => /\s/.test(character) || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

function validateWorkosConfig(issuer: string, apiKey: string | undefined): void {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch (error) {
    throw new AuthConfigError('Invalid WorkOS issuer URL', { parentError: Errors.toError(error) });
  }
  if (url.protocol !== 'https:' || issuer !== url.origin || !isValidApiKey(apiKey)) {
    throw new AuthConfigError('Invalid WorkOS issuer or API key');
  }
}

function parseGithubIdentities(raw: unknown): readonly IIdentityBootstrapReference[] {
  if (!Array.isArray(raw) || raw.length > 128) {
    throw new AuthProviderError('WorkOS returned an invalid identity list');
  }
  const subjects = new Set<string>();
  for (const entry of raw as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AuthProviderError('WorkOS returned a malformed identity entry');
    }
    const value = entry as Record<string, unknown>;
    if (typeof value.provider !== 'string' || !GITHUB_PROVIDERS.has(value.provider)) continue;
    if (value.type !== 'OAuth' || typeof value.idp_id !== 'string' || !GITHUB_ID_PATTERN.test(value.idp_id)) {
      throw new AuthProviderError('WorkOS returned an invalid GitHub provider identity');
    }
    subjects.add(value.idp_id);
  }
  return [...subjects].map((subject) => ({ provider: 'github', subject }));
}

function parseActiveSessionIds(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const activeIds: string[] = [];
  for (const entry of data.slice(0, 50)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as { id?: unknown; status?: unknown; ended_at?: unknown };
    if (typeof item.id !== 'string' || !WORKOS_SESSION_ID_PATTERN.test(item.id)) continue;
    if (item.status !== undefined && item.status !== 'active') continue;
    if (item.ended_at !== undefined && item.ended_at !== null) continue;
    activeIds.push(item.id);
  }
  return activeIds;
}

/** Optional WorkOS adapter: reads verified GitHub identities server-side for an authenticated OIDC subject. */
export class WorkosUserIdentities implements IVerifiedProviderIdentities {
  readonly #issuer: string;

  readonly #apiKey: string;

  readonly #fetch: typeof fetch;

  constructor(issuer: string, apiKey: string | undefined, doFetch: typeof fetch = fetch) {
    try {
      validateWorkosConfig(issuer, apiKey);
    } catch (error) {
      throw AuthErrorBoundary.toIdentityError(error, 'INVALID_CONFIG');
    }
    this.#issuer = issuer;
    this.#apiKey = apiKey!;
    this.#fetch = doFetch.bind(globalThis);
  }

  private authHeaders(): Record<string, string> {
    return { accept: 'application/json', authorization: 'Bearer ' + this.#apiKey };
  }

  private async readJsonBody(response: Response): Promise<unknown> {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new AuthProviderError('WorkOS response exceeded maximum byte limit');
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  }

  private async revokeSingleSession(sessionId: string): Promise<void> {
    const res = await this.#fetch(`${WORKOS_API_BASE}/sessions/revoke`, {
      method: 'POST',
      headers: { ...this.authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      console.warn('WorkOS session revoke returned non-OK', { status: res.status });
    }
  }

  async read(identity: IOidcIdentity): Promise<readonly IIdentityBootstrapReference[]> {
    const issuerMatches = identity?.issuer === this.#issuer;
    const subjectIsUserId = typeof identity?.subject === 'string' && WORKOS_USER_PATTERN.test(identity.subject);
    if (!issuerMatches || !subjectIsUserId) {
      console.warn('WorkOS identity shape rejected', { issuerMatches, subjectIsUserId });
      throw new IdentityError('INVALID_SIGN_IN');
    }
    try {
      const response = await this.#fetch(
        `${WORKOS_API_BASE}/users/${encodeURIComponent(identity.subject)}/identities`,
        { method: 'GET', headers: this.authHeaders(), redirect: 'manual', signal: AbortSignal.timeout(10_000) },
      );
      if (response.status !== 200) {
        throw new AuthProviderError('WorkOS identity lookup returned non-200 status', { details: { status: response.status } });
      }
      return parseGithubIdentities(await this.readJsonBody(response));
    } catch (error) {
      throw AuthErrorBoundary.toIdentityError(error, 'IDENTITY_UNAVAILABLE');
    }
  }

  /** Best-effort server-side revocation of active WorkOS AuthKit sessions on sign-out. */
  async revokeSessions(subject: string): Promise<void> {
    if (typeof subject !== 'string' || !WORKOS_USER_PATTERN.test(subject)) return;
    try {
      const listResponse = await this.#fetch(
        `${WORKOS_API_BASE}/users/${encodeURIComponent(subject)}/sessions?limit=50`,
        { method: 'GET', headers: this.authHeaders(), redirect: 'manual', signal: AbortSignal.timeout(5_000) },
      );
      if (listResponse.status !== 200) {
        console.warn('WorkOS session list failed during sign-out', { status: listResponse.status });
        return;
      }
      const activeIds = parseActiveSessionIds(await this.readJsonBody(listResponse));
      await Promise.allSettled(activeIds.map((sessionId) => this.revokeSingleSession(sessionId)));
    } catch (error) {
      // fallback: best-effort upstream WorkOS session revocation never blocks local sign-out
      Errors.toError(error);
      console.warn('WorkOS session revoke failed during sign-out');
    }
  }
}
