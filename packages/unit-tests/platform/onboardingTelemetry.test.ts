import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultFastModelOf } from '../../host-platform/src/platform/fastModel';
import { safeErrorOf } from '../../host-platform/src/platform/telemetry';
import { PlatformControl } from '../../host-platform/src/authorities/platform/platformControl';
import type { IPlatformControlRuntime } from '../../host-platform/src/authorities/platform/platformControl';
import { PLATFORM_CONTROL_ORIGIN, createPlatformStartSchemas, serverSchemaBuilder } from '../../server-action/src/server/server';
import { ServiceDefaultsCoordinator } from '../../services/src/protocol';
import type { IServiceConnection, IServicesHost } from '../../services/src/protocol';
import { verifiedRegistry } from '../tenancy/roleSetup';
import { serviceTechnicalWorkflow } from './serviceTechnicalWorkflow';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('defaultFastModelOf and telemetry sanitization', () => {
  it('prefers OpenAI gpt-6-luna over Anthropic and OpenRouter unless explicitly overridden', () => {
    expect(defaultFastModelOf({ openai: 'sk-open', anthropic: 'sk-ant', openrouter: 'sk-or' }))
      .toEqual({ keys: { openai: 'sk-open', anthropic: 'sk-ant', openrouter: 'sk-or' }, model: 'gpt-6-luna' });
    expect(defaultFastModelOf({ anthropic: 'sk-ant' }))
      .toEqual({ keys: { openai: null, anthropic: 'sk-ant', openrouter: null }, model: 'claude-haiku-5-5' });
    expect(defaultFastModelOf({ openrouter: 'sk-or' }))
      .toEqual({ keys: { openai: null, anthropic: null, openrouter: 'sk-or' }, model: 'anthropic/claude-haiku-5.5' });
    expect(defaultFastModelOf({ openai: 'sk-open', anthropic: 'sk-ant' }, 'claude-sonnet-5-5'))
      .toMatchObject({ model: 'claude-sonnet-5-5' });
    expect(defaultFastModelOf({ openai: 'sk-open' }, 'claude-haiku-5-5')).toBeNull();
    expect(defaultFastModelOf({})).toBeNull();
  });

  it('extracts API status/body details while redacting secret tokens', () => {
    const apiError = Object.assign(new Error('Upstream failed with sk-ant-secret1234567890 and Bearer eyJabcdef1234567890'), {
      statusCode: 400,
      responseBody: '{"error":"insufficient_quota","key":"msi_token1234567890"}',
    });
    const details = safeErrorOf(apiError);
    expect(details.statusCode).toBe(400);
    expect(details.message).not.toContain('sk-ant-secret');
    expect(details.message).not.toContain('eyJabcdef');
    expect(details.message).toContain('[REDACTED]');
    expect(details.responseBody).not.toContain('msi_token');
    expect(details.responseBody).toContain('[REDACTED]');
  });

  it('logs structured error telemetry when PlatformControl returns 503', async () => {
    const registry = await verifiedRegistry(['operator', 'alice']);
    const operator = { id: 'u_operator' };
    const person = { id: 'u_alice', via: 'github', login: 'Alice' };
    await registry.setProjectLimit(operator, 2);
    const made = await registry.create({ subdomain: 'cab-telemetry', owner: operator, status: 'active' });
    if (!made.ok) throw new Error('cabinet fixture');
    const proof = {
      issuer: 'https://root.test', audience: 'mosetta:platform', personId: person.id, sessionId: 'sess', tokenId: 'tok',
      kind: 'session' as const, issuedAt: Math.floor(Date.now() / 1000) - 1, expiresAt: Math.floor(Date.now() / 1000) + 600, via: [],
    };
    const runtime: IPlatformControlRuntime = {
      hostProjectId: made.project.id,
      cabinetProjectId: made.project.id,
      provisioning: {
        registry,
        templateSubdomain: 'template',
        projectsDomain: 'sites.test',
        platformDomain: null,
        contentOf: () => ({ get: () => Promise.resolve(new Response(null, { status: 404 })), list: () => Promise.resolve([]), put: () => Promise.resolve(new Response()), delete: () => Promise.resolve(new Response()) }),
      },
      identity: () => Promise.resolve({ person, proof }),
      project: () => Promise.resolve(null),
      startSchemas: createPlatformStartSchemas(serverSchemaBuilder),
      start: {
        execute: () => Promise.reject(Object.assign(new Error('Anthropic rejected sk-ant-1234567890'), { statusCode: 400, responseBody: '{"error":{"message":"credit balance is too low"}}' })),
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await new PlatformControl(runtime).fetch(new Request(`${PLATFORM_CONTROL_ORIGIN}/start/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answers: [], facts: null, about: 'demo', language: 'Russian', role: 'developer', from: null }),
    }));
    expect(response.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(payload).toMatchObject({ tag: 'mosetta:telemetry', event: 'platform.control.error', path: '/start/plan', status: 503, code: 'PLATFORM_UNAVAILABLE' });
    expect(payload.error).toMatchObject({ statusCode: 400 });
    expect(JSON.stringify(payload)).not.toContain('sk-ant-1234567890');
  });
});

describe('connectDefaults deduplication and IO cleanup', () => {
  it('deduplicates concurrent calls for the same site and closes cleanly refused mutations', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stored = new Map<string, IServiceConnection>();
    let opens = 0;
    let finishes = 0;
    let releaseInstall!: () => void;
    const installWait = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    const session = { sub: 'u_1', via: 'github', login: 'andy' };
    const makeHost = (installStatus: number): IServicesHost => {
      const base: Omit<IServicesHost, 'management'> = {
        technical: serviceTechnicalWorkflow(null),
        secret: 'test-proof-secret',
        connections: {
          list: () => Promise.resolve([...stored.values()]),
          get: (brand) => Promise.resolve(stored.get(brand) ?? null),
          put: (connection) => {
            stored.set(connection.brand, connection);
            return Promise.resolve();
          },
          remove: (brand) => Promise.resolve(stored.delete(brand)),
          declined: () => Promise.resolve(new Set()),
          decline: () => Promise.resolve(),
        },
        installations: null,
        runAction: null,
        fetch: async (input, init) => {
          const req = new Request(input, init);
          if (req.method === 'GET') {
            return Response.json({ services: [{ brand: 'assistant', version: '0.0.9', grant: ['@code'] }] });
          }
          await installWait;
          return installStatus === 200
            ? Response.json({ installation: 'ins_1', key: 'msi_1.secret' })
            : Response.json({ error: { code: 'NOT_CONFIRMED', message: 'refused' } }, { status: installStatus });
        },
      };
      return {
        ...base,
        management: {
          human: () => Promise.reject(new Error('not used')),
          defaults: () => {
            opens++;
            return Promise.resolve({
              host: { ...base, management: undefined },
              finish: () => {
                finishes++;
                return Promise.resolve();
              },
            });
          },
        },
      };
    };

    const defaults = [{ publisher: 'https://assistant.dedup.test', brand: 'assistant' }];
    const hostOk = makeHost(200);
    const p1 = new ServiceDefaultsCoordinator(hostOk).connectDefaults({
      url: new URL('https://site-dedup.test/__mosetta__/services'),
      session,
      defaults,
      now: 1000,
    });
    const p2 = new ServiceDefaultsCoordinator(hostOk).connectDefaults({
      url: new URL('https://site-dedup.test/__mosetta__/services'),
      session,
      defaults,
      now: 1000,
    });
    releaseInstall();
    await Promise.all([p1, p2]);
    expect(opens).toBe(1);
    expect(finishes).toBe(1);
    expect(stored.has('assistant')).toBe(true);

    // A cleanly refused default install still finishes its IO mutation so no active row leaks.
    stored.clear();
    opens = 0;
    finishes = 0;
    const hostRefused = makeHost(403);
    await new ServiceDefaultsCoordinator(hostRefused).connectDefaults({
      url: new URL('https://site-refused.test/__mosetta__/services'),
      session,
      defaults,
      now: 1000,
    });
    expect(opens).toBe(1);
    expect(finishes).toBe(1);
    expect(stored.has('assistant')).toBe(false);
  });
});
