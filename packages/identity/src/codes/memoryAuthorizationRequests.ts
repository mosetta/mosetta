import { IdentityError } from '../errors/identityError';
import { IdentityAuthorizationRequests } from './authorizationRequests';
import type { IIdentityAuthorizationRequest, IIdentityAuthorizationRequests, IIdentityConsentView } from './authorizationModel';

export class MemoryIdentityAuthorizationRequests implements IIdentityAuthorizationRequests {
  private readonly requests = new Map<string, IIdentityAuthorizationRequest>();

  create(request: IIdentityAuthorizationRequest): Promise<void> {
    for (const [hash, row] of this.requests) if (row.expiresAt <= request.createdAt) this.requests.delete(hash);
    if (this.requests.has(request.hash)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    this.requests.set(request.hash, structuredClone(request));
    return Promise.resolve();
  }

  read(hash: string, now: number): Promise<IIdentityAuthorizationRequest | null> {
    const row = this.requests.get(hash);
    return Promise.resolve(row && row.expiresAt > now ? structuredClone(row) : null);
  }

  async bind(hash: string, view: IIdentityConsentView, now: number): Promise<IIdentityAuthorizationRequest | null> {
    const valid = IdentityAuthorizationRequests.view(view);
    const row = this.requests.get(hash);
    if (!row || row.expiresAt <= now || !valid) return null;
    if (row.view === null) this.requests.set(hash, { ...row, view: valid });
    const bound = await this.read(hash, now);
    return bound?.view?.personId === view.personId && bound.view.sessionId === view.sessionId ? bound : null;
  }

  take(
    ...args: [hash: string, personId: string, sessionId: string, now: number]
  ): Promise<IIdentityAuthorizationRequest | null> {
    const [hash, personId, sessionId, now] = args;
    const row = this.requests.get(hash);
    if (!row || row.expiresAt <= now || row.view?.personId !== personId || row.view.sessionId !== sessionId) return Promise.resolve(null);
    this.requests.delete(hash);
    return Promise.resolve(structuredClone(row));
  }
}
