import { describe, expect, it, vi } from 'vitest';
import type { ILineInstruction } from '../../router/src/core/core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { ServerAction, defineServerSide, DiServerAction } from '../../server-action/src/server/server';
import { createTelemetryGrant } from '../../server/src/factory/gateTelemetry';
import { buildInvocationBindings } from '../../server/src/factory/recomposeCodec';
import type { IGrants } from '../../server/src/factory/shared';
import { renderLiveDocument } from '../../server/src/ssr/shellHtml';
import { logsLinesOf, parseLogsArgs, runLogs } from '../../cli/src/logs.mjs';

@DiServerAction({ actionName: 'boom', serverModuleName: 'orders' } as never)
class FailingExternalAction extends ServerAction<Record<string, never>, { ok: boolean }> {
  authorize(): boolean {
    return true;
  }

  createSchema({ builder }: { builder: { object: (s: Record<string, never>) => unknown } }): never {
    return builder.object({}) as never;
  }

  action(): Promise<{ ok: boolean }> {
    throw new Error('order failed with secret sk-live-1234567890abcdef1234567890');
  }
}

describe('PM-0004 external ServerAction & SSR diagnostics and mosetta logs', () => {
  it('buildInvocationBindings injects project-isolated TELEMETRY into external ServerAction and SSR isolates and strips secrets', async () => {
    const collected: ITelemetryEvent[] = [];
    const trace = new RequestTrace({ projectId: 'proj_alpha', traceId: '01950000-0000-7000-8000-000000000044', stage: 'edge' });
    const grant = createTelemetryGrant({
      trace,
      projectId: 'proj_alpha',
      emitEvents: (events) => {
        collected.push(...events);
      },
    });
    const grants: IGrants = {
      store: () => ({}),
      secrets: null,
      database: null,
      telemetry: grant,
      actions: [],
      actionsKey: null,
      outbound: null,
      callerOutbound: null,
    };
    const iso: ILineInstruction = {
      cacheId: 'sa:@acme/shop@2.1.0/orders/server',
      modules: {},
      data: {},
    };
    const bindings = buildInvocationBindings({
      iso,
      request: new Request('https://shop.test/api/server-action/@acme/shop@2.1.0/orders/server/boom', {
        method: 'POST',
        headers: { [TRACE_ID_HEADER]: trace.traceId },
      }),
      registry: [],
      grants,
      assets: [],
    });
    const telemetryBinding = bindings.TELEMETRY as { emit(events: readonly ITelemetryEvent[]): void };
    expect(telemetryBinding).toBeDefined();

    // Execute external ServerAction using the injected TELEMETRY binding
    const side = defineServerSide({ services: [FailingExternalAction] });
    const res = await side.fetch(
      new Request('https://shop.test/api/server-action/@acme/shop@2.1.0/orders/server/boom', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TRACE_ID_HEADER]: trace.traceId },
        body: '{}',
      }),
      { TELEMETRY: telemetryBinding },
    );
    expect(res.status).toBe(500);
    expect(res.headers.get(TRACE_ID_HEADER)).toBe(trace.traceId);
    const body = (await res.json()) as { error: { code: string; traceId?: string } };
    expect(body.error.code).toBe('SERVER_ACTION_FAILED');
    expect(body.error.traceId).toBe(trace.traceId);

    // Verify telemetry event arrived with forced projectId, tile metadata, traceId, stack, and redacted secret
    expect(collected.length).toBe(1);
    expect(collected[0].projectId).toBe('proj_alpha');
    expect(collected[0].traceId).toBe(trace.traceId);
    expect(collected[0].tileBrand).toBe('@acme/shop');
    expect(collected[0].tileName).toBe('orders');
    expect(collected[0].tileVersion).toBe('2.1.0');
    expect(collected[0].tileSide).toBe('server');
    expect(collected[0].name).toBe('action.error');
    expect(String(collected[0].attrs.stack ?? '')).toContain('Error');
    expect(JSON.stringify(collected[0])).not.toContain('sk-live-1234567890abcdef1234567890');

    // Attempted cross-project spoofing inside isolate is overridden to proj_alpha
    telemetryBinding.emit([{ ...collected[0], projectId: 'proj_victim' }]);
    expect(collected[1].projectId).toBe('proj_alpha');
  });

  it('SSR degraded failure emits ssr.error with stack, tile version, and traceId via TELEMETRY', async () => {
    const emitted: ITelemetryEvent[] = [];
    const traceId = '01950000-0000-7000-8000-000000000055';
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await renderLiveDocument({
      binding: {
        substitutions: {},
        renderShell: () => Promise.resolve(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<!doctype html><html><body>shell</body></html>'));
            controller.close();
          },
        })),
      },
      request: new Request('https://shop.test/checkout', { headers: { [TRACE_ID_HEADER]: traceId } }),
      env: {
        TELEMETRY: {
          emit: (events) => {
            emitted.push(...events);
          },
        },
      },
      base: 'https://code.test/',
      tileHostBases: {},
      view: {
        doc: {
          name: 'checkout',
          pattern: '/checkout',
          reference: '@acme/shop@2.1.0/page',
          ssr: true,
          settings: {},
          children: [],
        } as never,
        catalog: {
          '@acme/shop@2.1.0/page/component': {
            id: '@acme/shop@2.1.0/page/component',
            reference: { namespace: '@acme/shop', name: 'page', version: '2.1.0', type: 'component' },
          },
        } as never,
        graph: {} as never,
        scripts: [],
      } as never,
      languages: { defaultLanguage: 'en', languages: ['en'] },
      link: () => Promise.reject(new Error('SSR render crash in checkout')),
    });
    warn.mockRestore();
    expect(res.headers.get('x-mosetta-degraded')).toBe('1');
    expect(res.headers.get(TRACE_ID_HEADER)).toBe(traceId);
    expect(emitted.length).toBe(1);
    expect(emitted[0].name).toBe('ssr.error');
    expect(emitted[0].stage).toBe('ssr');
    expect(emitted[0].traceId).toBe(traceId);
    expect(emitted[0].tileBrand).toBe('@acme/shop');
    expect(emitted[0].tileName).toBe('page');
    expect(emitted[0].tileVersion).toBe('2.1.0');
    expect(emitted[0].tileSide).toBe('ssr');
    expect(emitted[0].message).toContain('SSR render crash');
  });

  it('mosetta logs parses flags, queries /__mosetta__/logs/recent with --trace, renders symbolicated stacks, and fails honestly on 503/403', async () => {
    const parsed = parseLogsArgs(['logs', '--site', 'https://docs.mosetta.link', '--trace', 'tr-123', '--level', 'error', '--limit', '10']);
    expect(parsed.site).toBe('https://docs.mosetta.link');
    expect(parsed.trace).toBe('tr-123');
    expect(parsed.level).toBe('error');
    expect(parsed.limit).toBe(10);

    let capturedUrl = '';
    const mockResult = {
      events: [{
        ts: '2026-12-10T19:00:00.000Z',
        level: 'error',
        stage: 'action',
        name: 'action.error',
        tileBrand: '@acme/shop',
        tileName: 'orders',
        tileVersion: '2.1.0',
        tileSide: 'server',
        statusCode: 500,
        durationMs: 14,
        traceId: 'tr-123',
        message: 'order failed',
        attrs: { stack: 'Error: order failed\n  at min.js:1:42' },
        symbolicated: {
          stackHash: '1',
          resolvedStack: '    at submitOrder (src/orders.ts:42:5)',
          topFile: 'src/orders.ts',
          topLine: 42,
          topCol: 5,
          topFunction: 'submitOrder',
          status: 'ok',
          symbolicatedAt: '2026-12-10T19:00:01.000Z',
          sourceContext: [
            { line: 41, text: 'export function submitOrder() {', highlight: false },
            { line: 42, text: '  throw new Error("order failed");', highlight: true },
            { line: 43, text: '}', highlight: false },
          ],
        },
      }],
      total: 1,
      hasMore: false,
    };

    const res = await runLogs(process.cwd(), {
      ...parsed,
      token: 'tok-test',
      fetchImpl: (input: Parameters<typeof fetch>[0]) => {
        capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return Promise.resolve(Response.json(mockResult, { status: 200 }));
      },
    });
    expect(capturedUrl).toContain('https://docs.mosetta.link/__mosetta__/logs/recent?');
    expect(capturedUrl).toContain('traceId=tr-123');
    expect(capturedUrl).toContain('level=error');
    expect(capturedUrl).not.toContain('symbolicate=');

    const lines = logsLinesOf(res, { raw: false }).join('\n');
    expect(lines).toContain('src/orders.ts:42:5 (submitOrder)');
    expect(lines).toContain('>   42 |   throw new Error("order failed");');

    const rawLines = logsLinesOf(res, { raw: true }).join('\n');
    expect(rawLines).toContain('min.js:1:42');

    // Also exercise unauthenticated 401 path and cabinet auto-derivation from --site URL
    await expect(runLogs(process.cwd(), {
      site: 'https://docs.mosetta.link',
      dir: '/nonexistent-dir-for-test',
      env: {},
      fetchImpl: () => Promise.resolve(Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 })),
    })).rejects.toThrow(/401|sign in/i);

    // Honest failure on 503 telemetry unavailable
    await expect(runLogs(process.cwd(), {
      ...parsed,
      token: 'tok-test',
      fetchImpl: () => Promise.resolve(Response.json({ error: { code: 'TELEMETRY_UNAVAILABLE' } }, { status: 503 })),
    })).rejects.toThrow(/telemetry is not enabled or unavailable/);
  });
});
