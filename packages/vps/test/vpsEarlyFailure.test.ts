import { channel } from 'node:diagnostics_channel';
import { describe, expect, it, vi } from 'vitest';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import { IdentityError } from '@mosetta/identity';
import { serveHost } from '@mosetta/host-platform/host';
import type { IHostConfig } from '@mosetta/host-platform/host';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import { VpsFailureProfile } from '../src/vpsFailureProfile';

describe('early 503 and protected telemetry', () => {
  it.each(['POST', 'GET'])('keeps %s identity refusal entirely out of project telemetry', async method => {
    const bus = channel('mosetta.vps.failure');
    const logs: unknown[] = [];
    const log = (x: unknown) => logs.push(x);
    const emit = vi.fn();
    const origin = 'https://secret.invalid';
    const moduleId = '@mosetta/editor@0.0.177/content/server';
    const pathname = method === 'POST' ? '/api/server-action/' + moduleId + '/listPages' : '/workbench/pages';
    const req = new Request(origin + pathname + '?x=secret', {
      method, headers: { authorization: 'Bearer secret', origin, accept: 'text/html' },
    });
    const spy = vi.spyOn(IdentityHostAccess.prototype, 'caller').mockRejectedValue(new IdentityError('IDENTITY_UNAVAILABLE'));
    const gate = { fetch: async (...args: Parameters<FactoryGate['fetch']>) => args[8]!(args[0], {
      moduleId, actionName: 'listPages',
      source: { store: 'provider-private', provider: 'host', path: 'content.js', integrity: 'sha256-fixture' }, endpoint: null,
    }) } as unknown as FactoryGate;
    bus.subscribe(log);
    try {
      const note = VpsFailureProfile.forRequest(method)!;
      const config: IHostConfig = {
        projectId: 'secret', publicOrigin: origin, telemetry: { sink: { emit } }, providers: [], providerOrigin: origin,
        identity: note.identity(req, 'secret', {}, {}), sessionSecret: null, authOrigin: null, people: new Map(),
        scopeIds: ['common'], editPages: ['/workbench'], loader: null, translator: null, platformDomain: null,
      };
      const pending: Promise<unknown>[] = [];
      const response = await serveHost(req, config, gate, { waitUntil: p => pending.push(p) });
      note.finish(response);
      await Promise.all(pending);
      expect(response.status).toBe(503);
      expect(emit).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalled();
      expect(logs).toEqual([method.toLowerCase() + '.callerFailed']);
      expect(await response.text()).not.toMatch(/secret|callerFailed/);
      expect(JSON.stringify([...response.headers])).not.toMatch(/secret|callerFailed/);
    } finally {
      spy.mockRestore();
      bus.unsubscribe(log);
    }
  });
});
