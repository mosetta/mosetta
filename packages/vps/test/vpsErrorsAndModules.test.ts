import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import { describe, expect, it } from 'vitest';
import { CapabilityBridge } from '../src/capabilityBridge';
import { renderDenoEntrySource } from '../src/denoIsolateTemplates';
import { buildCapabilityManifest } from '../src/edgeRuntimeTypes';
import { validateModuleFilename } from '../src/isolateMaterializer';
import {
  VPS_CAPABILITY_PATH,
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_ERROR_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_TOKEN_HEADER,
  VpsConfigError,
  VpsError,
  VpsIdpError,
  VpsRuntimeError,
  VpsStorageError,
  createDevIdp,
  createVpsHostExports,
  denoEdgeRuntimeHost,
} from '../src/vps';
import {
  isLoopbackCapabilityRequest,
  normalizeHostname,
  parsePositiveInt,
  resolveVpsConfig,
} from '../src/vpsEnvConfig';
import { VpsInternalLoopback } from '../src/vpsInternalLoopback';
import { resolveVpsProviders } from '../src/vpsProviders';

describe('VpsError hierarchy', () => {
  it('extends AppError with stable type tags, defaults, and ErrorGate boundary normalization', () => {
    const configErr = new VpsConfigError('missing secret key');
    const runtimeErr = new VpsRuntimeError('isolate failed', { status: 502, retryable: true });
    const idpErr = new VpsIdpError('bad JWK');
    const storageErr = new VpsStorageError('db unconfigured');

    for (const err of [configErr, runtimeErr, idpErr, storageErr]) {
      expect(err).toBeInstanceOf(VpsError);
      expect(err).toBeInstanceOf(AppError);
      expect(AppError.isAnyAppError(err)).toBe(true);
    }

    expect(AppError.isAppError<VpsConfigError>(configErr, 'VPS_CONFIG_ERROR')).toBe(true);
    expect(AppError.isAppError<VpsRuntimeError>(runtimeErr, 'VPS_RUNTIME_ERROR')).toBe(true);
    expect(AppError.isAppError<VpsIdpError>(idpErr, 'VPS_IDP_ERROR')).toBe(true);
    expect(AppError.isAppError<VpsStorageError>(storageErr, 'VPS_STORAGE_ERROR')).toBe(true);

    const normalized = ErrorGate.normalize(storageErr);
    expect(normalized.isAppError).toBe(true);
    expect(normalized.payload.status).toBe(503);
    expect(normalized.payload.code).toBe('VPS_STORAGE_ERROR');
    expect(normalized.payload.message).toBe('VPS storage binding is unavailable');
  });

  it('throws domain VpsError subclasses from exportsBridge and denoEdgeRuntimeHost', async () => {
    const exportsObj = createVpsHostExports({
      cabinetProjectId: () => 'cab-1',
    });

    expect(() => exportsObj.DatabaseCapability({ props: { project: 'p1' } }).query('SELECT 1', []))
      .toThrow(VpsStorageError);

    await expect(
      exportsObj.SecretsCapability({ props: { project: 'p1', namespace: 'app', module: 'm' } }).get('KEY'),
    ).rejects.toBeInstanceOf(VpsConfigError);

    const host = denoEdgeRuntimeHost();
    expect(() => host.createUserWorker({ servicePath: '/tmp/x' })).toThrow(VpsRuntimeError);
    expect(() => host.mkdir('/tmp/x')).toThrow(VpsRuntimeError);
  });
});

describe('Isolate materializer validation and CapabilityBridge error paths', () => {
  it('rejects unsafe isolate module paths with VpsRuntimeError', () => {
    for (const bad of ['', '/etc/passwd', '../escape.js', 'a/../b.js', 'a\\b.js', 'a\0b.js', './dot.js']) {
      expect(() => validateModuleFilename(bad)).toThrow(VpsRuntimeError);
    }
    expect(validateModuleFilename('chunks/page.js')).toBe('chunks/page.js');
  });

  it('rejects non-POST, missing tokens, unknown bindings, and malformed database/secrets/fetch calls', async () => {
    const bridge = new CapabilityBridge({
      maxCapabilityLifetimeMs: 10_000,
      now: () => 1_000,
      publicReadOrigins: [],
    });

    const getRes = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`));
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get(VPS_CAP_ERROR_HEADER)).toBe('1');

    const noTokenRes = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
    }));
    expect(noTokenRes.status).toBe(403);

    const release = bridge.register(
      'tok-1',
      {
        SECRETS: { get: () => Promise.resolve(null) },
        DATABASE: {
          query: () => Promise.resolve({ columns: [], rows: [], changes: 0, lastRowId: 0, rowsRead: 0, rowsWritten: 0 }),
          batch: () => Promise.resolve([]),
          migrate: () => Promise.resolve([]),
        },
        CALLER_OUTBOUND: { fetch: () => Promise.resolve(new Response('ok')) },
      },
      { caps: [{ name: 'SECRETS', kind: 'secrets' }], data: { FOO: 'bar' } },
    );

    const initRes = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: { [VPS_CAP_TOKEN_HEADER]: 'tok-1', [VPS_CAP_OP_HEADER]: 'init' },
    }));
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toEqual({ caps: [{ name: 'SECRETS', kind: 'secrets' }], data: { FOO: 'bar' } });

    const ungrantedRes = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-1',
        [VPS_CAP_BINDING_HEADER]: 'STORE_0',
        [VPS_CAP_OP_HEADER]: 'get',
      },
    }));
    expect(ungrantedRes.status).toBe(403);

    const badSecretOp = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-1',
        [VPS_CAP_BINDING_HEADER]: 'SECRETS',
        [VPS_CAP_OP_HEADER]: 'delete',
      },
    }));
    expect(badSecretOp.status).toBe(400);

    const badDbOp = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-1',
        [VPS_CAP_BINDING_HEADER]: 'DATABASE',
        [VPS_CAP_OP_HEADER]: 'drop',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    }));
    expect(badDbOp.status).toBe(400);

    const missingUrlFetch = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-1',
        [VPS_CAP_BINDING_HEADER]: 'CALLER_OUTBOUND',
        [VPS_CAP_OP_HEADER]: 'fetch',
      },
    }));
    expect(missingUrlFetch.status).toBe(400);

    release();
    bridge.dispose();
  });

  it('bridges TELEMETRY emit capability across isolates and drains waitUntil emits after release', async () => {
    const received: unknown[][] = [];
    const bridge = new CapabilityBridge({
      maxCapabilityLifetimeMs: 10_000,
      now: () => 1_000,
      publicReadOrigins: [],
    });
    const bindings = {
      SECRETS: { get: () => Promise.resolve('top-secret') },
      TELEMETRY: {
        emit: (events: readonly unknown[]) => {
          received.push([...events]);
        },
      },
    };
    const manifest = buildCapabilityManifest(bindings);
    expect(manifest.caps).toEqual([
      { name: 'SECRETS', kind: 'secrets' },
      { name: 'TELEMETRY', kind: 'telemetry' },
    ]);
    expect(manifest.data).toEqual({});

    const release = bridge.register('tok-tel', bindings, manifest);
    const activeRes = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-tel',
        [VPS_CAP_BINDING_HEADER]: 'TELEMETRY',
        [VPS_CAP_OP_HEADER]: 'emit',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ events: [{ name: 'action.ok' }] }),
    }));
    expect(activeRes.status).toBe(200);
    expect(received).toEqual([[{ name: 'action.ok' }]]);

    // Release immediately revokes privileged bindings while permitting one waitUntil telemetry flush.
    release();
    expect(bridge.activeCount).toBe(0);

    const revokedSecrets = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-tel',
        [VPS_CAP_BINDING_HEADER]: 'SECRETS',
        [VPS_CAP_OP_HEADER]: 'get',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'X' }),
    }));
    expect(revokedSecrets.status).toBe(403);

    const drainedRes = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-tel',
        [VPS_CAP_BINDING_HEADER]: 'TELEMETRY',
        [VPS_CAP_OP_HEADER]: 'emit',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ events: [{ name: 'action.error' }] }),
    }));
    expect(drainedRes.status).toBe(200);
    expect(received).toEqual([[{ name: 'action.ok' }], [{ name: 'action.error' }]]);

    // Drain slot is one-shot; a second post-release emit is rejected.
    const secondDrained = await bridge.handleRequest(new Request(`http://127.0.0.1:9000${VPS_CAPABILITY_PATH}`, {
      method: 'POST',
      headers: {
        [VPS_CAP_TOKEN_HEADER]: 'tok-tel',
        [VPS_CAP_BINDING_HEADER]: 'TELEMETRY',
        [VPS_CAP_OP_HEADER]: 'emit',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ events: [{ name: 'late' }] }),
    }));
    expect(secondDrained.status).toBe(403);

    const entrySource = renderDenoEntrySource({});
    expect(entrySource.match(/function makeTelemetryProxy/g)).toHaveLength(1);
    expect(entrySource).toContain('cap.kind === \'telemetry\'');
    bridge.dispose();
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
  it('resolves unified S3/provider/media config and enforces loopback checks cleanly', () => {
    expect(parsePositiveInt('42', 10)).toBe(42);
    expect(parsePositiveInt('0', 10)).toBe(10);
    expect(parsePositiveInt('abc', 10)).toBe(10);
    expect(normalizeHostname('https://Cabinet.Mosetta.Localhost/', 'fb')).toBe('cabinet.mosetta.localhost');
    expect(normalizeHostname('', 'fb')).toBe('fb');

    const loopbackUrl = new URL('http://127.0.0.1:9000/__mosetta_vps_cap__');
    expect(isLoopbackCapabilityRequest(new Request(loopbackUrl), loopbackUrl)).toBe(true);
    expect(isLoopbackCapabilityRequest(new Request(loopbackUrl, { headers: { 'x-real-ip': '203.0.113.5' } }), loopbackUrl)).toBe(false);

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
