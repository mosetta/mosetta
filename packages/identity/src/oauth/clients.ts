import { DEVICE_GRANT } from '../device/model';
import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy, identityNow } from '../access/policy';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityRedirects } from './redirectUris';
import type { TIdentityClock } from '../access/model';

export interface IIdentityOAuthClient {
  readonly id: string;
  readonly name: string;
  readonly redirectUris: readonly string[];
  readonly createdAt: number;
  readonly grantTypes: readonly TIdentityOAuthGrant[];
}

export type TIdentityOAuthGrant = 'authorization_code' | 'refresh_token' | typeof DEVICE_GRANT;

const supportedGrants: readonly TIdentityOAuthGrant[] = ['authorization_code', 'refresh_token', DEVICE_GRANT];

export interface IIdentityOAuthClients {
  create(client: IIdentityOAuthClient): Promise<void>;
  read(id: string): Promise<IIdentityOAuthClient | null>;
}

/** Public registrations represent programs only; trusted browser clients use a private flow. */
export class IdentityOAuthClients {
  constructor(private readonly store: IIdentityOAuthClients, private readonly now: TIdentityClock = identityNow) {}

  static copy(input: unknown): IIdentityOAuthClient | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const value = input as Record<string, unknown>;
    if (!AccessPassPolicy.text(value.id, 512) || !AccessPassPolicy.text(value.name, 200)
      || !Array.isArray(value.redirectUris) || !value.redirectUris.length || value.redirectUris.length > 16
      || !value.redirectUris.every(IdentityRedirects.valid) || new Set(value.redirectUris).size !== value.redirectUris.length
      || !Array.isArray(value.grantTypes) || !value.grantTypes.length || value.grantTypes.length > 3
      || !value.grantTypes.includes('authorization_code')
      || !value.grantTypes.every((one) => supportedGrants.includes(one as TIdentityOAuthGrant)) || new Set(value.grantTypes).size !== value.grantTypes.length
      || !Number.isSafeInteger(value.createdAt) || (value.createdAt as number) < 0) return null;
    return { id: value.id, name: value.name, redirectUris: [...value.redirectUris] as string[], createdAt: value.createdAt as number,
      grantTypes: [...(value.grantTypes as TIdentityOAuthGrant[])] };
  }

  async register(input: { readonly name: string; readonly redirectUris: readonly string[]; readonly grantTypes?: readonly TIdentityOAuthGrant[] }): Promise<IIdentityOAuthClient> {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((one) => !['name', 'redirectUris', 'grantTypes'].includes(one))) throw new IdentityError('INVALID_REQUEST');
    const client = IdentityOAuthClients.copy({ id: 'client_' + IdentitySecrets.random(), name: input.name, redirectUris: input.redirectUris,
      grantTypes: input.grantTypes ?? ['authorization_code', 'refresh_token'], createdAt: this.now() });
    if (!client) throw new IdentityError('INVALID_REQUEST');
    await this.store.create(client);
    return IdentityOAuthClients.copy(client)!;
  }

  async read(id: string): Promise<IIdentityOAuthClient | null> {
    if (!AccessPassPolicy.text(id, 512)) return null;
    const client = IdentityOAuthClients.copy(await this.store.read(id));
    return client?.id === id ? client : null;
  }
}

export class MemoryIdentityOAuthClients implements IIdentityOAuthClients {
  private readonly clients = new Map<string, IIdentityOAuthClient>();

  create(client: IIdentityOAuthClient): Promise<void> {
    const valid = IdentityOAuthClients.copy(client);
    if (!valid) return Promise.reject(new IdentityError('INVALID_REQUEST'));
    if (this.clients.has(valid.id)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    this.clients.set(valid.id, valid);
    return Promise.resolve();
  }

  read(id: string): Promise<IIdentityOAuthClient | null> {
    return Promise.resolve(IdentityOAuthClients.copy(this.clients.get(id)));
  }
}
