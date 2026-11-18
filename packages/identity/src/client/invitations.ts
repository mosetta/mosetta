export interface IInvitationShown {
  readonly id: string;
  readonly roleIds: readonly string[];
  readonly issuerId: string;
  readonly state: 'pending' | 'accepted' | 'revoked' | 'expired';
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}
export interface IInvitationList { readonly projectId: string; readonly revision: number; readonly invitations: readonly IInvitationShown[] }
export interface ICreatedInvitation { readonly id: string; readonly url: string; readonly expiresAtMs: number }

/** No automatic retries: an unknown response may already have committed the operation. */
export class ProjectInvitationsClient {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  private async request(path: string, command?: unknown): Promise<unknown> {
    const response = await this.fetchImpl(path, { method: command ? 'POST' : 'GET', credentials: 'same-origin',
      headers: { accept: 'application/json', ...(command ? { 'content-type': 'application/json' } : {}) },
      ...(command ? { body: JSON.stringify(command) } : {}), signal: AbortSignal.timeout(15_000), cache: 'no-store', referrerPolicy: 'no-referrer' });
    const value = await response.json() as { error?: { message?: string } };
    if (!response.ok) throw new Error(value?.error?.message ?? 'The invitation request did not finish. Reload before trying again.');
    return value;
  }

  async list(path: string): Promise<IInvitationList> {
    const value = await this.request(path) as IInvitationList;
    if (!value || typeof value.projectId !== 'string' || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.invitations)
      || !(value.invitations as readonly IInvitationShown[]).every((one) => one && typeof one.id === 'string' && typeof one.issuerId === 'string'
        && Array.isArray(one.roleIds) && one.roleIds.every((id: unknown) => typeof id === 'string')
        && ['pending', 'accepted', 'revoked', 'expired'].includes(one.state) && Number.isSafeInteger(one.createdAtMs) && Number.isSafeInteger(one.expiresAtMs))) throw new Error('The site returned an invalid invitation list.');
    return value;
  }

  async create(path: string, revision: number, roleIds: readonly string[]): Promise<ICreatedInvitation> {
    const value = await this.request(path, { do: 'create', revision, roleIds }) as ICreatedInvitation;
    let url: URL;
    try {
      url = new URL(value?.url);
    } catch {
      throw new Error('The site returned an invalid invitation link.');
    }
    if (!value || typeof value.id !== 'string' || !Number.isSafeInteger(value.expiresAtMs) || url.username || url.password
      || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('The site returned an invalid invitation link.');
    return value;
  }

  async revoke(path: string, revision: number, id: string): Promise<void> {
    const value = await this.request(path, { do: 'revoke', revision, id }) as { revoked?: boolean };
    if (value?.revoked !== true) throw new Error('The site returned an invalid invitation result.');
  }
}
