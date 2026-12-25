import { describe, expect, it, vi } from 'vitest';
import { TRACE_ID_HEADER, TraceIdGenerator } from '@mosetta/telemetry-core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { serveHost } from '../../host-platform/src/host';
import type { IHostConfig } from '../../host-platform/src/host';
import { withIdentity } from '../../host-platform/src/host/gateKeeper';
import { ProjectAccess } from '../../server-action/src/access/access';
import { hostSessionOf } from '../../host-platform/src/host/hostIdentity';
import { HostActionTrace } from '../../host-platform/src/host/hostActionTelemetry';
import type { TActionMeasure } from '../../host-platform/src/host/hostActionTelemetry';
import { applyGateTelemetry, createTelemetryGrant } from '../../server/src/factory/gateTelemetry';
import { HostContextCodec, IDENTITY_HEADER } from '../../server-action/src/core/core';
import type { FactoryGate } from '../../server/src/FactoryGate';
import { firstParty, hostIdentityFixture } from '../platform/hostIdentityFixture';

const origin = 'https://acme.mosetta.app';
const actionModule = '@mosetta/editor@0.0.97/content/server';
const actionPath = '/api/server-action/' + actionModule;
const cabinetModule = '@mosetta/platform@0.0.46/projects/server';
const tracePrefix = 'workbench.action.';

async function fixture(host: 'project' | 'cabinet' = 'project') {
  const identity = await hostIdentityFixture();
  const projectId = host === 'cabinet' ? identity.cabinet.id : identity.acme.id;
  const cookie = await identity.cookie(identity.octocat, origin);
  const outsiderCookie = await identity.cookie(identity.bob, origin);
  const secret = 'local-workbench-telemetry-fixture';
  const events: ITelemetryEvent[] = [];
  const traces: TActionMeasure['listTrace'][] = [];
  const action = { status: 200, provider: 'host', name: '', decision: '' };
  const sink = { emit: (batch: readonly ITelemetryEvent[]) => {
    events.push(...batch);
  } };
  const config: IHostConfig = {
    telemetry: { sink, tokenSecret: secret },
    projectId,
    publicOrigin: origin,
    providers: [],
    providerOrigin: origin,
    sessionSecret: null,
    authOrigin: null,
    people: new Map(),
    scopeIds: ['common'],
    editPages: ['/workbench'],
    loader: null,
    translator: null,
    platformDomain: null,
  };
  const runner = vi.fn(async (...args: Parameters<FactoryGate['fetch']>) => {
    const request = args[0];
    const pathname = new URL(request.url).pathname;
    const moduleId = pathname.slice('/api/server-action/'.length, pathname.lastIndexOf('/'));
    const routed = await args[8]!(request, {
      moduleId,
      actionName: action.name || pathname.slice(pathname.lastIndexOf('/') + 1),
      source: { store: 'provider-private', path: 'content.js', integrity: 'sha256-fixture', provider: action.provider },
      endpoint: null,
    });
    if (routed instanceof Response) return routed;
    expect(args[9]?.clientConfigFor).toBeUndefined();
    args[9]?.onWorkerDecision?.(action.decision);
    const grant = createTelemetryGrant(args[9])?.({ side: 'server' });
    const checkpoint = {
      name: 'workbench.list.phase', durationMs: 4.5, attrs: { phase: 'read', extra: 'editor-secret' },
      projectId: 'spoofed-project', traceId: 'spoofed-trace', host: 'spoofed-host', message: 'editor-secret',
    } as unknown as ITelemetryEvent;
    await grant?.emit([checkpoint, checkpoint, { ...checkpoint, name: 'action.ok', attrs: { phase: 'total' } },
      { ...checkpoint, attrs: { phase: 'private' } }, { ...checkpoint, attrs: { phase: 'filter' }, durationMs: 3 }]);
    await args[9]?.emitEvents?.([Number.NaN, -1, Number.MAX_VALUE].map(durationMs => ({
      ...checkpoint, attrs: { phase: 'total' }, durationMs,
    })));
    const answer = Response.json({
      ok: !!HostContextCodec.parseCaller(routed.request.headers.get(IDENTITY_HEADER)),
    }, {
      status: action.status,
      headers: {
        'server-timing': 'epoch;dur=12, generation;dur=15, render;dur=431, other;dur=949;desc="timing-description-marker"',
      },
    });
    return applyGateTelemetry(request, answer, args[9]);
  });
  const gate = { fetch: runner } as unknown as FactoryGate;
  const serve = async (request: Request, telemetry = config.telemetry): Promise<Response> => {
    const after: Promise<unknown>[] = [];
    const adapter = identity.adapter(request, projectId);
    const eventConfig: IHostConfig = { ...config, telemetry, identity: adapter,
      execution: (inward, _target, measure) => {
        traces.push(measure?.listTrace);
        return Promise.resolve({ request: inward });
      },
    };
    const cabinetConfig: IHostConfig = {
      ...eventConfig,
      platformExecution: async (selected, target) => {
        if (target.moduleId !== cabinetModule) return null;
        const caller = await adapter.caller();
        expect(caller?.current.may ?? []).toEqual([]);
        const interactive = await adapter.interactive();
        return { request: withIdentity(selected, hostSessionOf(interactive), []) };
      },
    };
    const response = await serveHost(
      request, host === 'cabinet' ? cabinetConfig : eventConfig, gate,
      {
        waitUntil: (work) => {
          after.push(work);
        },
      },
    );
    await Promise.all(after);
    return response;
  };
  return { events, serve, cookie, outsiderCookie, projectId, traces, action };
}

function call(action: string, headers: Record<string, string>, query = ''): Request {
  return new Request(origin + actionPath + '/' + action + query, {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    body: '{"kind":"pages","note":"request-body-marker"}',
  });
}

describe('protected server-action telemetry through the host and sink', () => {
  it('records an authenticated action and captures its phases without retaining the request body', async () => {
    const held = await fixture();
    const spoofedTrace = TraceIdGenerator.newTraceId();
    const response = await held.serve(call('listPages', {
      ...firstParty(held.cookie), [TRACE_ID_HEADER]: spoofedTrace,
    }, '?previewGrant=request-query-marker'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const { events } = held;
    expect(events.map((event) => event.name)).toEqual(expect.arrayContaining([
      tracePrefix + 'start', tracePrefix + 'phase', tracePrefix + 'end',
    ]));
    expect(events.every((event) => event.projectId === held.projectId)).toBe(true);
    expect(events.every((event) => event.visitorHash === '')).toBe(true);
    expect(events.every((event) => Number.isFinite(event.durationMs) && event.durationMs >= 0)).toBe(true);
    const trace = events[0]?.traceId;
    expect(trace).toBeTruthy();
    expect(trace).not.toBe(spoofedTrace);
    expect(response.headers.get(TRACE_ID_HEADER)).toBe(trace);
    expect(new Set(events.map((event) => event.traceId))).toEqual(new Set([trace]));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: tracePrefix + 'phase', attrs: expect.objectContaining({ phase: 'admission.identity', offsetMs: expect.any(Number) }) }),
      expect.objectContaining({ name: tracePrefix + 'phase', attrs: expect.objectContaining({ phase: 'runner.render', offsetMs: expect.any(Number) }), durationMs: 431 }),
    ]));
    expect(events.some((event) => event.attrs.phase === 'runner.other')).toBe(false);
    expect(held.traces).toEqual([{ traceId: trace, startedAt: expect.any(Number), host: 'acme.mosetta.app' }]);
    expect(events.filter(e => String(e.attrs.phase).startsWith('editor.')).map(e => [e.attrs, e.durationMs])).toEqual([
      [{ actionName: 'listPages', phase: 'editor.read', offsetMs: expect.any(Number) }, 4.5],
      [{ actionName: 'listPages', phase: 'editor.filter', offsetMs: expect.any(Number) }, 3],
    ]);
    expect(events.every(e => e.name.startsWith(tracePrefix))).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/request-(body|query)-marker|timing-description-marker|octocat|mosetta-session|editor-secret|spoofed/);
  });

  it('counts only fixed worker decisions for an authorized list and does not expose them in response headers', async () => {
    const held = await fixture();
    held.action.status = 503;
    held.action.decision = 'system-busy';
    const response = await held.serve(call('listPages', firstParty(held.cookie)));
    expect(response.status).toBe(503);
    expect([...response.headers.values()].join(' ')).not.toContain('system-busy');
    held.action.decision = 'private-worker-key';
    await held.serve(call('listPages', firstParty(held.cookie)));
    expect(held.events.filter(event => event.name === 'worker.admission')).toMatchObject([{
      projectId: held.projectId, traceId: response.headers.get(TRACE_ID_HEADER),
      stage: 'action', attrs: { reason: 'system-busy' }, durationMs: 0,
    }]);
    expect(JSON.stringify(held.events)).not.toContain('private-worker-key');
  });

  it('leaves guest and neighboring action behavior intact and emits no events', async () => {
    const held = await fixture();
    const guest = await held.serve(call('listPages', {
      [IDENTITY_HEADER]: '{"id":"spoofed-person"}',
      [TRACE_ID_HEADER]: TraceIdGenerator.newTraceId(),
    }));
    expect(guest.status).toBe(200);
    expect(await guest.json()).toEqual({ ok: false });
    expect(guest.headers.has(TRACE_ID_HEADER)).toBe(false);

    const outsider = await held.serve(call('listPages', firstParty(held.outsiderCookie)));
    expect(outsider.status).toBe(200);
    expect(await outsider.json()).toEqual({ ok: true });
    expect(outsider.headers.has(TRACE_ID_HEADER)).toBe(false);

    const neighbor = await held.serve(call('saveDraft', firstParty(held.cookie)));
    expect(neighbor.status).toBe(200);
    expect(await neighbor.json()).toEqual({ ok: true });
    expect(neighbor.headers.has(TRACE_ID_HEADER)).toBe(false);

    expect(held.events).toEqual([]);
    expect(held.traces.every(trace => trace === undefined)).toBe(true);
  });

  it('publishes no private phases for a rejected, mismatched or external action', async () => {
    const held = await fixture();
    held.action.provider = 'ext/other';
    await held.serve(call('listPages', firstParty(held.cookie)));
    held.action.provider = 'host';
    held.action.name = 'saveDraft';
    await held.serve(call('listPages', firstParty(held.cookie)));
    expect(held.traces).toEqual([undefined, undefined]);
    held.action.name = 'listPages';
    for (const status of [401, 403]) {
      held.action.status = status;
      expect((await held.serve(call('listPages', firstParty(held.cookie)))).status).toBe(status);
    }
    expect(held.events).toEqual([]);
  });

  it('withholds private read metadata when the project or allowance does not match', () => {
    for (const [projectId, permission] of [['other', 'content.read'], ['acme', 'site.remove']]) {
      const emit = vi.fn();
      const trace = new HostActionTrace({ actionName: 'listPages', moduleId: actionModule }, { sink: { emit } },
        { host: new URL(origin).host, projectId: 'acme' });
      const request = call('listPages', {
        [IDENTITY_HEADER]: JSON.stringify({ id: 'member', may: [{ projectId, permission, scopeId: '*' }] }),
      });
      trace.admit(ProjectAccess.withContext(request, { projectId, scopeIds: ['common'] }));
      expect(trace.measure.listTrace).toBeUndefined();
      trace.finish(Response.json({}));
      expect(emit).not.toHaveBeenCalled();
    }
  });

  it('omits protected read metadata when telemetry is disabled', async () => {
    const held = await fixture();
    const response = await held.serve(call('listPages', firstParty(held.cookie)), null);
    expect(response.headers.has(TRACE_ID_HEADER)).toBe(false);
    expect(held.events).toEqual([]);
    expect(held.traces).toEqual([undefined]);
  });

  it('preserves the action response when the telemetry sink fails', async () => {
    const held = await fixture();
    const emit = vi.fn(() => {
      throw new Error('test telemetry sink failure');
    });
    const response = await held.serve(call('listPages', firstParty(held.cookie)), { sink: { emit } });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('records a globally authenticated myAccount call on the cabinet without project grants', async () => {
    const held = await fixture('cabinet');
    const account = (headers?: Record<string, string>) => new Request(origin + '/api/server-action/' + cabinetModule + '/myAccount', {
      method: 'POST', headers, body: '{}',
    });
    const signed = await held.serve(account(firstParty(held.outsiderCookie)));
    const traceId = signed.headers.get(TRACE_ID_HEADER);
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ ok: true });
    expect(traceId).toBeTruthy();

    const guest = await held.serve(account());
    expect(guest.status).toBe(200);
    expect(await guest.json()).toEqual({ ok: false });
    expect(guest.headers.has(TRACE_ID_HEADER)).toBe(false);

    expect(held.events.filter((event) => event.name === tracePrefix + 'end')).toMatchObject([
      { traceId, projectId: held.projectId, attrs: { actionName: 'myAccount' } },
    ]);
  });
});
