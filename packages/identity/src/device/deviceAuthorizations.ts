import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityAuthorizationCodes } from '../codes/authorizationCodes';
import { AccessPassPolicy } from '../access/policy';
import { IdentityRedirects } from '../oauth/redirectUris';
import { IdentityValidation } from '../validation';
import { DEVICE_GRANT, IdentityDeviceError } from './model';
import type { TIdentityClock } from '../access/model';
import type { IdentityAuthorizationService } from '../codes/authorizationService';
import type { IIdentityOAuthClient, IdentityOAuthClients } from '../oauth/clients';
import type { IdentityProgramTokens } from '../oauth/programTokens';
import type { IIdentityTokens } from '../sessions/model';
import type { IIdentityDevices } from './model';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface IDeviceStartResponse {
  readonly device_code: string;
  readonly user_code: string;
  readonly verification_uri: string;
  readonly verification_uri_complete: string;
  readonly expires_in: number;
  readonly interval: number;
}

/** Device transport reuses the ordinary program consent and PKCE code exchange. */
export class IdentityDeviceAuthorizations {
  private readonly origin: string;

  private readonly devices: IIdentityDevices;

  private readonly clients: IdentityOAuthClients;

  private readonly authorization: IdentityAuthorizationService;

  private readonly programs: IdentityProgramTokens;

  private readonly codes: IdentityAuthorizationCodes;

  private readonly now: TIdentityClock;

  constructor(
    ...args: [
      origin: string,
      devices: IIdentityDevices,
      clients: IdentityOAuthClients,
      authorization: IdentityAuthorizationService,
      programs: IdentityProgramTokens,
      codes: IdentityAuthorizationCodes,
      now?: TIdentityClock,
    ]
  ) {
    const [origin, devices, clients, authorization, programs, codes, now = AccessPassPolicy.now] = args;
    this.origin = origin;
    this.devices = devices;
    this.clients = clients;
    this.authorization = authorization;
    this.programs = programs;
    this.codes = codes;
    this.now = now;
    if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
  }

  originOf(): string {
    return this.origin;
  }

  private async client(id: string): Promise<IIdentityOAuthClient> {
    const client = await this.clients.read(id);
    if (!client || !client.grantTypes.includes(DEVICE_GRANT) || !client.grantTypes.includes('authorization_code')
      || !client.redirectUris.includes(this.origin + '/device/complete')) throw new IdentityError('INVALID_PASS');
    return client;
  }

  private static userCode(): string {
    return [...crypto.getRandomValues(new Uint8Array(8))].map((one) => ALPHABET[one & 31]).join('');
  }

  async start(input: { clientId: string; challenge: string; resource?: string }): Promise<IDeviceStartResponse> {
    if (!IdentityValidation.isPlainObject(input) || !IdentityValidation.hasOnlyKeys(input, ['clientId', 'challenge', 'resource'])
      || !IdentitySecrets.isToken(input.challenge)
      || (input.resource !== undefined && !IdentityRedirects.valid(input.resource))) throw new IdentityError('INVALID_REQUEST');
    const client = await this.client(input.clientId);
    const deviceCode = IdentitySecrets.random();
    const userCode = IdentityDeviceAuthorizations.userCode();
    const state = IdentitySecrets.random();
    const request = await this.authorization.programRequest({ clientId: client.id, redirectUri: this.origin + '/device/complete',
      challenge: input.challenge, state, ...(input.resource ? { resource: input.resource } : {}) });
    const now = this.now();
    const expiresAt = Math.min(now + 600, request.expiresAt);
    await this.devices.create({ hash: await IdentitySecrets.hash(deviceCode), userHash: await IdentitySecrets.hash(userCode),
      stateHash: await IdentitySecrets.hash(state), clientId: client.id, challenge: input.challenge, authorizationNonce: request.nonce,
      createdAt: now, expiresAt, interval: 5, nextPollAt: now + 5, status: 'pending', code: null, consumedAt: null });
    const shown = userCode.slice(0, 4) + '-' + userCode.slice(4);
    return { device_code: deviceCode, user_code: shown, verification_uri: this.origin + '/device',
      verification_uri_complete: this.origin + '/device?user_code=' + shown, expires_in: expiresAt - now, interval: 5 };
  }

  async verification(code: string, clientAddress = 'unknown'): Promise<string> {
    if (!AccessPassPolicy.text(clientAddress, 128)) throw new IdentityError('INVALID_REQUEST');
    if (!await this.devices.permitVerification(await IdentitySecrets.hash(clientAddress), this.now())) throw new IdentityError('FORBIDDEN');
    if (typeof code !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i.test(code)) throw new IdentityError('INVALID_REQUEST');
    const device = await this.devices.byUser(await IdentitySecrets.hash(code.replace('-', '').toUpperCase()), this.now());
    if (!device || device.status !== 'pending' || device.consumedAt !== null || device.expiresAt <= this.now()
      || !IdentitySecrets.isToken(device.authorizationNonce)) throw new IdentityError('INVALID_REQUEST');
    await this.client(device.clientId);
    return this.origin + '/authorize?request=' + device.authorizationNonce;
  }

  async complete(state: string, code: string | null): Promise<void> {
    if (!IdentitySecrets.isToken(state) || (code !== null && !IdentitySecrets.isToken(code))) throw new IdentityError('INVALID_REQUEST');
    const hash = await IdentitySecrets.hash(state);
    const device = await this.devices.byState(hash, this.now());
    if (!device || device.status !== 'pending' || device.consumedAt !== null) throw new IdentityError('INVALID_REQUEST');
    await this.client(device.clientId);
    if (code !== null && !await this.codes.programBinding(code, device.clientId, this.origin + '/device/complete', device.challenge)) {
      throw new IdentityError('INVALID_PASS');
    }
    if (!await this.devices.complete(hash, code, this.now())) throw new IdentityError('INVALID_REQUEST');
  }

  async poll(input: { clientId: string; deviceCode: string; verifier: string }): Promise<IIdentityTokens> {
    if (!IdentityValidation.isPlainObject(input) || !IdentityValidation.hasOnlyKeys(input, ['clientId', 'deviceCode', 'verifier'])
      || !AccessPassPolicy.text(input.clientId, 512) || !IdentitySecrets.isToken(input.deviceCode)) throw new IdentityDeviceError('invalid_grant');
    await this.client(input.clientId);
    const challenge = await IdentityAuthorizationCodes.challenge(input.verifier);
    const result = await this.devices.poll(await IdentitySecrets.hash(input.deviceCode), input.clientId, challenge, this.now());
    if (!result) throw new IdentityDeviceError('expired_token');
    if (result.result === 'pending') throw new IdentityDeviceError('authorization_pending');
    if (result.result === 'slow_down') throw new IdentityDeviceError('slow_down');
    if (result.result === 'denied') throw new IdentityDeviceError('access_denied');
    if (!result.device.code || result.device.consumedAt === null) throw new IdentityDeviceError('invalid_grant');
    // The durable device is already consumed. An unknown exchange/response can never be retried.
    return this.programs.exchange({ clientId: input.clientId, code: result.device.code,
      redirectUri: this.origin + '/device/complete', verifier: input.verifier });
  }
}
