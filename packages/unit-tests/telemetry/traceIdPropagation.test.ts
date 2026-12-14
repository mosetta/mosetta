import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import { applyGateTelemetry } from '../../server/src/factory/gateTelemetry';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { extractTraceId } from '../../ui/src/components/errorNotice';

class TestDbError extends AppError {
  constructor() {
    super({
      appErrorType: 'DB_FAILED',
      message: 'secret password=xyz leaked',
      status: 500,
      exposure: 'internal',
    });
  }
}

describe('PM-0034 end-to-end traceId propagation', () => {
  it('ErrorGate.toJsonResponse attaches x-mosetta-trace-id header and JSON body traceId without leaking internal messages', async () => {
    const internalErr = new TestDbError();
    const res = ErrorGate.toJsonResponse(internalErr, { traceId: '01950000-0000-7000-8000-000000000001' });
    expect(res.status).toBe(500);
    expect(res.headers.get(TRACE_ID_HEADER)).toBe('01950000-0000-7000-8000-000000000001');
    const body = (await res.json()) as { error: string; message: string; traceId?: string };
    expect(body.traceId).toBe('01950000-0000-7000-8000-000000000001');
    expect(body.message).toBe('Internal error');
    expect(body.message).not.toContain('secret');
  });

  it('applyGateTelemetry stamps traceId header and injects traceId into JSON error payloads', async () => {
    const trace = new RequestTrace({ projectId: 'proj1', traceId: '01950000-0000-7000-8000-000000000002', stage: 'edge' });
    const req = new Request('https://site.test/api/server-action/@acme/pkg@1.0.0/tile/server/doFail', { method: 'POST' });
    const raw = Response.json({ error: { code: 'SERVER_ACTION_FAILED', message: 'boom' } }, { status: 500 });
    const enriched = await applyGateTelemetry(req, raw, { trace });
    expect(enriched.headers.get(TRACE_ID_HEADER)).toBe('01950000-0000-7000-8000-000000000002');
    const body = (await enriched.json()) as { error: { code: string; message: string; traceId?: string } };
    expect(body.error.traceId).toBe('01950000-0000-7000-8000-000000000002');
  });

  it('applyGateTelemetry propagates incoming traceId header on HTML degraded responses', async () => {
    const trace = new RequestTrace({ projectId: 'proj1', traceId: '01950000-0000-7000-8000-000000000003', stage: 'edge' });
    const req = new Request('https://site.test/about');
    const raw = new Response('<html><body>shell</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-mosetta-degraded': '1' },
    });
    const enriched = await applyGateTelemetry(req, raw, { trace });
    expect(enriched.headers.get(TRACE_ID_HEADER)).toBe('01950000-0000-7000-8000-000000000003');
    expect(trace.toEvents().some((e) => e.name === 'ssr.degraded')).toBe(true);
  });

  it('extractTraceId reads traceId from top-level and AppError details', () => {
    expect(extractTraceId({ traceId: 'abc-123' })).toBe('abc-123');
    expect(extractTraceId({ details: { traceId: 'def-456' } })).toBe('def-456');
    expect(extractTraceId(new Error('plain'))).toBeUndefined();
    expect(extractTraceId(null)).toBeUndefined();
  });
});
