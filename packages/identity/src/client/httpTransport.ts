import { IdentityError } from '../errors/identityError';
import { ProjectAccessRevisions } from '../authorization/accessRevision';
import type { ICurrentProjectAccess } from '../authorization/currentModel';
import type { IIdentityProfile } from '../server/identityService';
import type { IIdentityTransport } from './identityClient';

/** Sends the actual bearer only to the configured identity origin, never following redirects. */
export class IdentityHttpTransport implements IIdentityTransport {
  private readonly origin: string;

  constructor(origin: string, private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init), private readonly timeoutMs = 5000) {
    try {
      const url = new URL(origin);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)
        || url.username || url.password || url.search || url.hash || url.pathname !== '/'
        || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new IdentityError('INVALID_CONFIG');
      this.origin = url.origin;
    } catch {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  private async request(path: string, token: string, body?: unknown): Promise<unknown> {
    try {
      const headers = new Headers({ authorization: `Bearer ${token}`, accept: 'application/json' });
      if (body !== undefined) headers.set('content-type', 'application/json');
      const response = await this.fetchImpl(`${this.origin}${path}`, { method: body === undefined ? 'GET' : 'POST', headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new IdentityError(response.status === 401 ? 'INVALID_PASS' : response.status === 400 ? 'INVALID_REQUEST' : 'IDENTITY_UNAVAILABLE');
      }
      return await response.json();
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async current(token: string, projectId: string, options: { readonly fresh: boolean }): Promise<ICurrentProjectAccess> {
    const current = await this.request('/capabilities', token, { projectId, fresh: options.fresh }) as ICurrentProjectAccess;
    ProjectAccessRevisions.require(current?.accessRevision);
    return current;
  }

  async profile(token: string): Promise<IIdentityProfile> {
    return await this.request('/profile', token) as IIdentityProfile;
  }
}
