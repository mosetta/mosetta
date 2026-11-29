import { DEVICE_GRANT } from '../device/model';
import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityValidation } from '../validation';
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
  constructor(private readonly store: IIdentityOAuthClients, private readonly now: TIdentityClock = AccessPassPolicy.now) {}

  private static validRedirects(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.length > 0 && value.length <= 16
      && value.every(IdentityRedirects.valid) && new Set(value).size === value.length;
  }

  private static validGrants(value: unknown): value is readonly TIdentityOAuthGrant[] {
    return Array.isArray(value) && value.length > 0 && value.length <= 3
      && value.includes('authorization_code')
      && value.every((one) => supportedGrants.includes(one as TIdentityOAuthGrant))
      && new Set(value).size === value.length;
  }

  static copy(input: unknown): IIdentityOAuthClient | null {
    if (!IdentityValidation.isPlainObject(input)) return null;
    if (!AccessPassPolicy.text(input.id, 512) || !AccessPassPolicy.text(input.name, 200)
      || !IdentityOAuthClients.validRedirects(input.redirectUris)
      || !IdentityOAuthClients.validGrants(input.grantTypes)
      || !IdentityValidation.isSafeIntInRange(input.createdAt, 0)) return null;
    return {
      id: input.id, name: input.name, redirectUris: [...input.redirectUris],
      createdAt: input.createdAt, grantTypes: [...input.grantTypes],
    };
  }

  async register(input: { readonly name: string; readonly redirectUris: readonly string[]; readonly grantTypes?: readonly TIdentityOAuthGrant[] }): Promise<IIdentityOAuthClient> {
    if (!IdentityValidation.isPlainObject(input) || !IdentityValidation.hasOnlyKeys(input, ['name', 'redirectUris', 'grantTypes'])) {
      throw new IdentityError('INVALID_REQUEST');
    }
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
