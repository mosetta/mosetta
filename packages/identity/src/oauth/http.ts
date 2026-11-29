import { DEVICE_GRANT, IdentityDeviceError } from '../device/model';
import type { IdentityDeviceAuthorizations } from '../device/deviceAuthorizations';
import { IdentityError } from '../errors/identityError';
import { IdentityBodies } from '../server/bodies';
import { IdentityOAuthClients } from './clients';
import { IdentityProgramTokens } from './programTokens';
import { IdentityRedirects } from './redirectUris';
import { AccessPassPolicy } from '../access/policy';
import { IdentityValidation } from '../validation';
import type { TIdentityClock } from '../access/model';
import type { IIdentityTokens } from '../sessions/model';
import type { TIdentityOAuthGrant } from './clients';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };

/** Public OAuth protocol. Browser credentials and interactive exchange are private server operations. */
export class IdentityOAuthHttp {
  private readonly origin: string;

  private readonly clients: IdentityOAuthClients;

  private readonly programs: IdentityProgramTokens;

  private readonly now: TIdentityClock;

  private readonly devices: IdentityDeviceAuthorizations | null;

  constructor(
    ...args: [
      origin: string,
      clients: IdentityOAuthClients,
      programs: IdentityProgramTokens,
      now?: TIdentityClock,
      devices?: IdentityDeviceAuthorizations | null,
    ]
  ) {
    const [origin, clients, programs, now = AccessPassPolicy.now, devices = null] = args;
    this.clients = clients;
    this.programs = programs;
    this.now = now;
    this.devices = devices;
    const url = IdentityValidation.parseAllowedUrl(origin, { requireRootPath: true });
    if (!url) throw new IdentityError('INVALID_CONFIG');
    this.origin = url.origin;
  }

  private static json(value: unknown, status = 200): Response {
    return Response.json(value, { status, headers: { ...cors, 'cache-control': 'no-store' } });
  }

  private static error(error: string, status = 400): Response {
    return IdentityOAuthHttp.json({ error }, status);
  }

  private metadata(): Response {
    return IdentityOAuthHttp.json({ issuer: this.origin, authorization_endpoint: this.origin + '/authorize', token_endpoint: this.origin + '/token',
      registration_endpoint: this.origin + '/register', jwks_uri: this.origin + '/.well-known/jwks.json', response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', ...(this.devices ? [DEVICE_GRANT] : [])],
      ...(this.devices ? { device_authorization_endpoint: this.origin + '/device_authorization' } : {}), token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] });
  }

  private async register(request: Request): Promise<Response> {
    const input = await IdentityBodies.json(request, 65_536);
    if (!IdentityValidation.isPlainObject(input)) throw new IdentityError('INVALID_REQUEST');
    if (Object.keys(input).some((key) => ['mode', 'kind', 'personId', 'sessionId', 'may', 'ceiling', 'roles'].includes(key))
      || input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== 'none'
      || input.response_types !== undefined && (!Array.isArray(input.response_types) || input.response_types.length !== 1 || input.response_types[0] !== 'code')) {
      return IdentityOAuthHttp.error('invalid_client_metadata');
    }
    const client = await this.clients.register({ name: input.client_name === undefined ? 'Application' : input.client_name as string, redirectUris: input.redirect_uris as string[],
      ...(input.grant_types === undefined ? {} : { grantTypes: input.grant_types as TIdentityOAuthGrant[] }) });
    return IdentityOAuthHttp.json({ client_id: client.id, client_name: client.name, redirect_uris: client.redirectUris,
      client_id_issued_at: client.createdAt, grant_types: client.grantTypes, response_types: ['code'], token_endpoint_auth_method: 'none' }, 201);
  }

  private response(tokens: IIdentityTokens, refresh: boolean): Response {
    return IdentityOAuthHttp.json({ token_type: 'Bearer', access_token: tokens.accessToken,
      ...(refresh ? { refresh_token: tokens.refreshToken } : {}), session_expires_at: tokens.sessionExpiresAt, expires_in: Math.max(0, tokens.expiresAt - this.now()) });
  }

  private async token(request: Request): Promise<Response> {
    if (request.headers.has('authorization')) return IdentityOAuthHttp.error('invalid_client', 401);
    const value = await IdentityBodies.form(request, 16_384);
    if (!IdentityValidation.hasOnlyKeys(value, ['grant_type', 'client_id', 'code', 'redirect_uri', 'code_verifier', 'refresh_token', 'resource', 'scope', 'device_code'])) {
      return IdentityOAuthHttp.error('invalid_request');
    }
    if (value.scope) return IdentityOAuthHttp.error('invalid_scope');
    if (value.resource && !IdentityRedirects.valid(value.resource)) return IdentityOAuthHttp.error('invalid_target');
    const client = await this.clients.read(value.client_id);
    if (!client) return IdentityOAuthHttp.error('invalid_client', 401);
    if (value.grant_type === DEVICE_GRANT && this.devices) {
      const tokens = await this.devices.poll({ clientId: client.id, deviceCode: value.device_code, verifier: value.code_verifier });
      return this.response(tokens, client.grantTypes.includes('refresh_token'));
    }
    if (value.grant_type === 'authorization_code') {
      const tokens = await this.programs.exchange({ code: value.code, clientId: client.id, redirectUri: value.redirect_uri, verifier: value.code_verifier });
      return this.response(tokens, client.grantTypes.includes('refresh_token'));
    }
    if (value.grant_type === 'refresh_token') return this.response(await this.programs.refresh(client.id, value.refresh_token), true);
    return IdentityOAuthHttp.error('unsupported_grant_type');
  }

  private async deviceAuthorization(request: Request): Promise<Response> {
    if (request.headers.has('authorization')) return IdentityOAuthHttp.error('invalid_client', 401);
    const value = await IdentityBodies.form(request, 16_384);
    if (!IdentityValidation.hasOnlyKeys(value, ['client_id', 'code_challenge', 'code_challenge_method', 'resource'])
      || value.code_challenge_method !== 'S256') return IdentityOAuthHttp.error('invalid_request');
    return IdentityOAuthHttp.json(await this.devices!.start({ clientId: value.client_id, challenge: value.code_challenge,
      ...(value.resource ? { resource: value.resource } : {}) }));
  }

  private static mapError(error: unknown, path: string): Response {
    if (error instanceof IdentityDeviceError) return IdentityOAuthHttp.error(error.code);
    if (error instanceof IdentityError && error.code === 'INVALID_PASS') return IdentityOAuthHttp.error('invalid_grant');
    if (error instanceof IdentityError && error.code === 'INVALID_REQUEST') return IdentityOAuthHttp.error(path === '/register' ? 'invalid_client_metadata' : 'invalid_request');
    return IdentityOAuthHttp.error('temporarily_unavailable', 503);
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!['/.well-known/oauth-authorization-server', '/register', '/token', ...(this.devices ? ['/device_authorization'] : [])].includes(path)) return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404 });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const method = path === '/.well-known/oauth-authorization-server' ? 'GET' : 'POST';
    if (request.method !== method) return new Response(null, { status: 405, headers: { ...cors, allow: method, 'cache-control': 'no-store' } });
    try {
      if (path === '/.well-known/oauth-authorization-server') return this.metadata();
      if (path === '/device_authorization') return await this.deviceAuthorization(request);
      return path === '/register' ? await this.register(request) : await this.token(request);
    } catch (error) {
      // safe: OAuth HTTP boundary translates internal errors to RFC 6749 JSON error responses
      return IdentityOAuthHttp.mapError(error, path);
    }
  }
}
