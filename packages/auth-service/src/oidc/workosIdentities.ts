import { IdentityError } from '@mosetta/identity';
import type { IOidcIdentity } from '@mosetta/identity';
import type { IIdentityBootstrapReference } from '@mosetta/tenancy';
import type { IVerifiedProviderIdentities } from './verifiedPeople';

/** Optional WorkOS adapter: reads verified GitHub identities server-side for an authenticated OIDC subject. */
export class WorkosUserIdentities implements IVerifiedProviderIdentities {
  readonly #issuer: string;

  readonly #apiKey: string;

  readonly #fetch: typeof fetch;

  constructor(issuer: string, apiKey: string | undefined, doFetch: typeof fetch = fetch) {
    try {
      const url = new URL(issuer);
      if (url.protocol !== 'https:' || issuer !== url.origin || !apiKey || apiKey.length > 16_384
        || [...apiKey].some((character) => /\s/.test(character) || character.charCodeAt(0) < 32
          || character.charCodeAt(0) === 127)) throw new Error('invalid configuration');
    } catch {
      throw new IdentityError('INVALID_CONFIG');
    }
    this.#issuer = issuer;
    this.#apiKey = apiKey;
    this.#fetch = doFetch.bind(globalThis);
  }

  async read(identity: IOidcIdentity): Promise<readonly IIdentityBootstrapReference[]> {
    const issuerMatches = identity?.issuer === this.#issuer;
    const subjectIsUserId = typeof identity?.subject === 'string' && /^user_[A-Za-z0-9]{1,128}$/.test(identity.subject);
    if (!issuerMatches || !subjectIsUserId) {
      console.warn('WorkOS identity shape rejected', { issuerMatches, subjectIsUserId });
      throw new IdentityError('INVALID_SIGN_IN');
    }
    try {
      const response = await this.#fetch('https://api.workos.com/user_management/users/'
        + encodeURIComponent(identity.subject) + '/identities', {
        method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer ' + this.#apiKey },
        redirect: 'manual', signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 200) throw new Error('identity read failed');
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > 262_144) throw new Error('identity response too large');
      const identities: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!Array.isArray(identities) || identities.length > 128) throw new Error('invalid identity response');
      const subjects = new Set<string>();
      for (const entry of identities as unknown[]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid identity');
        const value = entry as Record<string, unknown>;
        if (!['GitHubOAuth', 'GithubOAuth'].includes(value.provider as string)) continue;
        if (value.type !== 'OAuth' || typeof value.idp_id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.idp_id)) throw new Error('invalid provider identity');
        subjects.add(value.idp_id);
      }
      return [...subjects].map((subject) => ({ provider: 'github', subject }));
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Best-effort server-side revocation of active WorkOS AuthKit sessions on sign-out. */
  async revokeSessions(subject: string): Promise<void> {
    if (typeof subject !== 'string' || !/^user_[A-Za-z0-9]{1,128}$/.test(subject)) return;
    const headers = { accept: 'application/json', authorization: 'Bearer ' + this.#apiKey };
    try {
      const listResponse = await this.#fetch('https://api.workos.com/user_management/users/'
        + encodeURIComponent(subject) + '/sessions?limit=50', {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      });
      if (listResponse.status !== 200) {
        console.warn('WorkOS session list failed during sign-out', { status: listResponse.status });
        return;
      }
      const bytes = await listResponse.arrayBuffer();
      if (bytes.byteLength > 262_144) return;
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      const data = body && typeof body === 'object' && !Array.isArray(body) && Array.isArray((body as { data?: unknown }).data)
        ? (body as { data: unknown[] }).data : [];
      const activeIds: string[] = [];
      for (const entry of data.slice(0, 50)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const item = entry as { id?: unknown; status?: unknown; ended_at?: unknown };
        if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(item.id)) continue;
        if (item.status !== undefined && item.status !== 'active') continue;
        if (item.ended_at !== undefined && item.ended_at !== null) continue;
        activeIds.push(item.id);
      }
      await Promise.allSettled(activeIds.map(async (sessionId) => {
        const res = await this.#fetch('https://api.workos.com/user_management/sessions/revoke', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: sessionId }),
          redirect: 'manual',
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          console.warn('WorkOS session revoke returned non-OK', { status: res.status });
        }
      }));
    } catch {
      console.warn('WorkOS session revoke failed during sign-out');
    }
  }
}
