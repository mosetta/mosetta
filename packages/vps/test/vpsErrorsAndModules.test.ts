import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import { describe, expect, it } from 'vitest';
import {
  VpsConfigError,
  VpsError,
  VpsIdpError,
  VpsStorageError,
  createDevIdp,
  createVpsHostExports,
} from '../src/vps';
import {
  normalizeHostname,
  parsePositiveInt,
  resolveVpsConfig,
} from '../src/vpsEnvConfig';
import { VpsInternalLoopback } from '../src/vpsInternalLoopback';
import { resolveVpsProviders } from '../src/vpsProviders';

describe('VpsError hierarchy', () => {
  it('extends AppError with stable type tags, defaults, and ErrorGate boundary normalization', () => {
    const configErr = new VpsConfigError('missing secret key');
    const idpErr = new VpsIdpError('bad JWK');
    const storageErr = new VpsStorageError('db unconfigured');

    for (const err of [configErr, idpErr, storageErr]) {
      expect(err).toBeInstanceOf(VpsError);
      expect(err).toBeInstanceOf(AppError);
      expect(AppError.isAnyAppError(err)).toBe(true);
    }

    expect(AppError.isAppError<VpsConfigError>(configErr, 'VPS_CONFIG_ERROR')).toBe(true);
    expect(AppError.isAppError<VpsIdpError>(idpErr, 'VPS_IDP_ERROR')).toBe(true);
    expect(AppError.isAppError<VpsStorageError>(storageErr, 'VPS_STORAGE_ERROR')).toBe(true);

    const normalized = ErrorGate.normalize(storageErr);
    expect(normalized.isAppError).toBe(true);
    expect(normalized.payload.status).toBe(503);
    expect(normalized.payload.code).toBe('VPS_STORAGE_ERROR');
    expect(normalized.payload.message).toBe('VPS storage binding is unavailable');
  });

  it('throws domain VpsError subclasses from exportsBridge', async () => {
    const exportsObj = createVpsHostExports({
      cabinetProjectId: () => 'cab-1',
    });

    expect(() => exportsObj.DatabaseCapability({ props: { project: 'p1' } }).query('SELECT 1', []))
      .toThrow(VpsStorageError);

    await expect(
      exportsObj.SecretsCapability({ props: { project: 'p1', namespace: 'app', module: 'm' } }).get('KEY'),
    ).rejects.toBeInstanceOf(VpsConfigError);
  });
});

describe('DevIdpService error handling', () => {
  it('throws VpsIdpError on invalid DEV_IDP_PRIVATE_JWK and rejects malformed OAuth requests', async () => {
    const badKeyIdp = createDevIdp({
      issuer: 'https://idp.mosetta.localhost',
      clientId: 'cli',
      clientSecret: 'sec',
      privateJwkJson: JSON.stringify({ kty: 'oct', k: 'invalid' }),
    });
    await expect(badKeyIdp.fetch(new Request('https://idp.mosetta.localhost/jwks'))).rejects.toBeInstanceOf(VpsIdpError);

    const idp = createDevIdp({
      issuer: 'https://idp.mosetta.localhost',
      clientId: 'cli',
      clientSecret: 'sec',
    });

    const badRespType = await idp.fetch(new Request('https://idp.mosetta.localhost/authorize?response_type=token&client_id=cli&redirect_uri=https://auth.mosetta.localhost/cb'));
    expect(badRespType.status).toBe(400);
    expect((await badRespType.json()).error).toBe('unsupported_response_type');

    const badPersona = await idp.fetch(new Request('https://idp.mosetta.localhost/authorize?response_type=code&client_id=cli&redirect_uri=https://auth.mosetta.localhost/cb&persona=ghost'));
    expect(badPersona.status).toBe(400);
    expect((await badPersona.json()).error).toBe('invalid_request');

    const badClient = await idp.fetch(new Request('https://idp.mosetta.localhost/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: 'cli', client_secret: 'wrong' }),
    }));
    expect(badClient.status).toBe(401);
    expect((await badClient.json()).error).toBe('invalid_client');
  });
});

describe('resolveVpsConfig, resolveVpsProviders, and VpsInternalLoopback', () => {
  it('resolves S3, provider and media configuration', () => {
    expect(parsePositiveInt('42', 10)).toBe(42);
    expect(parsePositiveInt('0', 10)).toBe(10);
    expect(parsePositiveInt('abc', 10)).toBe(10);
    expect(normalizeHostname('https://Cabinet.Mosetta.Localhost/', 'fb')).toBe('cabinet.mosetta.localhost');
    expect(normalizeHostname('', 'fb')).toBe('fb');

    const cfg = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.localhost',
      PROJECTS_DOMAIN: 'apps.mosetta.localhost',
      S3_INTERNAL_ENDPOINT: 'http://garage:3900/',
      S3_PUBLIC_ENDPOINT: 'https://s3.mosetta.localhost/',
      S3_ACCESS_KEY_ID: 'ak',
      S3_SECRET_ACCESS_KEY: 'sk',
      S3_BUCKET_CODE: 'custom-code',
    });
    expect(cfg.s3ProviderEndpoint).toBe('https://garage:3900');
    expect(cfg.s3InternalVirtualOrigin).toBe('https://garage:3900');
    expect(cfg.codeOrigin).toBe('https://s3.mosetta.localhost/custom-code');

    const providers = resolveVpsProviders(cfg);
    expect(providers.platformProvidersRaw).toContain('https://garage:3900/');
    expect(providers.apiProvidersRaw).toContain('https://s3.mosetta.localhost/custom-code/projects/api/');
    expect(providers.publishTargetsRaw).toContain('custom-code');
    expect(providers.mediaProfile?.publicBase).toBe('https://cdn.mosetta.localhost/');
  });

  it('rewrites virtual https:// S3 sidecar requests back to http:// while preserving POST bodies', async () => {
    const calls: Array<{ url: string; method: string; body: string }> = [];
    const cfg = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.localhost',
      S3_INTERNAL_ENDPOINT: 'http://garage:3900',
      S3_ACCESS_KEY_ID: 'ak',
      S3_SECRET_ACCESS_KEY: 'sk',
    });
    const loopback = new VpsInternalLoopback({
      config: cfg,
      now: () => 1_700_000_000_000,
      devIdp: null,
      baseFetch: async (input, init) => {
        const req = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
        calls.push({ url: req.url, method: req.method, body: req.method === 'POST' ? await req.text() : '' });
        return new Response('ok', { status: 200 });
      },
    });

    const res = await loopback.fetch('https://garage:3900/mosetta-projects/test.json', {
      method: 'POST',
      body: '{"a":1}',
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{
      url: 'http://garage:3900/mosetta-projects/test.json',
      method: 'POST',
      body: '{"a":1}',
    }]);

    const forbidden = await loopback.publicReadFetch(new Request('https://other.example.com/secret'));
    expect(forbidden.status).toBe(403);
    const publicOrigin = cfg.codeOrigin;
    for (const key of ['page//main.json', 'page/%zz.json', 'page%2fmain.json']) {
      expect((await loopback.publicReadFetch(new Request(`${publicOrigin}/${key}`))).status).toBe(400);
    }
    expect((await loopback.publicReadFetch(new Request(`${publicOrigin}/page/main.json`))).status).toBe(503);
    expect(calls).toHaveLength(1);
    expect(() => resolveVpsConfig({
      S3_ACCESS_KEY_ID: 'service', S3_PUBLIC_READ_ACCESS_KEY_ID: 'service', S3_PUBLIC_READ_SECRET_ACCESS_KEY: 'fixture',
    })).toThrow(/separate/);
  });
});
