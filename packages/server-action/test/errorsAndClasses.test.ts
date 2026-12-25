import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ServerActionError, ServerActionInvariantError } from '../src/errors';
import {
  CallerFetchError,
  DESCRIBE_HEADER,
  ENDPOINT_HEADER,
  fullServerTileId,
  HostContextCodec,
  JsonServerSerializer,
  PersonalMemoryError,
  ServerActionStreamReader,
  ServerActionStreamToken,
  ServerActionToken,
  ServerSerializer,
  serverActionRoute,
  STREAM_END_FRAME,
  streamEventFrame,
  WireCodec,
} from '../src/core/core';
import {
  CodeIoRefused,
  DiServerAction,
  DiServerEndpoint,
  DiServerStreamAction,
  PlatformControlError,
  ServerAction,
  ServerEndpoint,
  ServerSideRunner,
  ServerStreamAction,
  ServiceDescriber,
  ZodJsonSchemaConverter,
} from '../src/server/server';
import type { ICreateSchema, IServerActionAccess, IServerActionPayload, IServerEndpointCall, IServerStreamPayload } from '../src/server/server';
import { McpRpcDispatcher, textResult } from '../src/mcp/mcp';

describe('@mosetta/server-action error hierarchy', () => {
  it('migrates CallerFetchError, PersonalMemoryError, CodeIoRefused, and PlatformControlError onto ServerActionError/AppError', () => {
    const callerErr = new CallerFetchError(429, 'RATE_LIMITED', 'too many requests');
    expect(callerErr).toBeInstanceOf(AppError);
    expect(callerErr).toBeInstanceOf(ServerActionError);
    expect(callerErr.status).toBe(429);
    expect(callerErr.code).toBe('RATE_LIMITED');
    expect(callerErr.message).toBe('too many requests');
    expect(AppError.isAppError(callerErr, 'RATE_LIMITED')).toBe(true);

    const invalidCallerErr = new CallerFetchError(200, 'bad code!', 'fallback');
    expect(invalidCallerErr.status).toBe(503);
    expect(invalidCallerErr.code).toBe('CALLER_UNAVAILABLE');

    const memErr = new PersonalMemoryError(409, 'CONFLICT');
    expect(memErr).toBeInstanceOf(ServerActionError);
    expect(memErr.status).toBe(409);
    expect(memErr.code).toBe('CONFLICT');
    expect(memErr.message).toBe('The personal memory request could not be completed');

    const codeErr = new CodeIoRefused(403, 'CODE_FORBIDDEN');
    expect(codeErr).toBeInstanceOf(ServerActionError);
    expect(codeErr.status).toBe(403);
    expect(codeErr.code).toBe('CODE_FORBIDDEN');

    const platformErr = new PlatformControlError('QUOTA_EXCEEDED');
    expect(platformErr).toBeInstanceOf(ServerActionError);
    expect(platformErr.code).toBe('QUOTA_EXCEEDED');
    expect(platformErr.status).toBe(502);
  });

  it('throws ServerActionInvariantError instead of raw Error on callback origin mismatch and bad endpoint names', () => {
    const site = HostContextCodec.siteOfRequest(new Request('https://site.test/api/test'));
    expect(() => site.fetch('https://evil.test/steal')).toThrow(ServerActionInvariantError);
    expect(() => site.fetch('/ok', { headers: { authorization: 'Bearer x' } })).toThrow(ServerActionInvariantError);
    expect(() => DiServerEndpoint('not valid!')).toThrow(ServerActionInvariantError);
  });
});

describe('@mosetta/server-action OOP classes', () => {
  it('round-trips host context headers via WireCodec and HostContextCodec', () => {
    const encoded = WireCodec.toBase64Url('{"hello":"мир"}');
    expect(WireCodec.fromBase64Url(encoded)).toBe('{"hello":"мир"}');

    const siteHeader = HostContextCodec.encodeSite({
      origin: 'https://demo.test',
      code: { api: 'https://api.test', palette: 'demo-kit' },
    });
    expect(HostContextCodec.parseSite(siteHeader)).toEqual({
      origin: 'https://demo.test',
      code: { api: 'https://api.test', palette: 'demo-kit' },
    });

    const scopedSiteHeader = HostContextCodec.encodeSite({
      origin: 'https://demo.test',
      code: { api: 'https://api.test', palette: '@acme/pay-flow' },
    });
    expect(HostContextCodec.parseSite(scopedSiteHeader)).toEqual({
      origin: 'https://demo.test',
      code: { api: 'https://api.test', palette: '@acme/pay-flow' },
    });
    expect(fullServerTileId({ namespace: '@acme/billing', name: 'forms/checkout', version: '1.2.3' }))
      .toBe('@acme/billing@1.2.3/forms/checkout/server');
    expect(serverActionRoute('@acme/billing@1.2.3/forms/checkout/server', 'charge'))
      .toBe('/api/server-action/@acme/billing@1.2.3/forms/checkout/server/charge');
  });

  it('describes and executes actions through ServiceDescriber, ZodJsonSchemaConverter, and ServerSideRunner', async () => {
    const pingToken = new ServerActionToken<{ text: string }, { echoed: string }>({ actionName: 'ping' });

    @DiServerAction(pingToken, { description: 'Echo text', tool: true, readOnly: true })
    class PingAction extends ServerAction<{ text: string }, { echoed: string }> {
      authorize(_access: IServerActionAccess<{ text: string }>): boolean {
        return true;
      }

      createSchema({ builder }: ICreateSchema): z.ZodType<{ text: string }> {
        return builder.object({ text: builder.string().min(1) });
      }

      action({ input }: IServerActionPayload<{ text: string }>): Promise<{ echoed: string }> {
        return Promise.resolve({ echoed: input.text });
      }
    }

    const described = ServiceDescriber.describe([PingAction]);
    expect(described.actions).toHaveLength(1);
    expect(described.actions[0].tool).toBe('ping');
    expect(ZodJsonSchemaConverter.convert(z.object({ n: z.number().int().min(1) }))).toEqual({
      type: 'object',
      properties: { n: { type: 'integer', minimum: 1 } },
      required: ['n'],
      additionalProperties: false,
    });

    const runner = new ServerSideRunner([PingAction]);
    const res = await runner.fetch(new Request('https://site.test/api/server-action/a@1.0.0/b/server/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ok' }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echoed: 'ok' });
  });

  it('reads SSE frames via ServerActionStreamReader and dispatches MCP via McpRpcDispatcher', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(streamEventFrame({ step: 1 })));
        controller.enqueue(encoder.encode(STREAM_END_FRAME));
        controller.close();
      },
    });
    const seen: unknown[] = [];
    const end = await ServerActionStreamReader.read(stream, (event) => seen.push(event));
    expect(end).toEqual({});
    expect(seen).toEqual([{ step: 1 }]);

    const mcpRes = await McpRpcDispatcher.serve(
      new Request('https://site.test/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
      {
        name: 'demo',
        tools: () => Promise.resolve([]),
        call: () => Promise.resolve(textResult('ok')),
      },
    );
    expect(mcpRes.status).toBe(200);
    expect(await mcpRes.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('rejects non-POST methods with 405 Allow: POST and empty/malformed JSON with 400 INVALID_JSON without emitting action.error', async () => {
    const pingToken = new ServerActionToken<{ text: string }, { echoed: string }>({ actionName: 'ping' });
    const privToken = new ServerActionToken<{ text: string }, { echoed: string }>({ actionName: 'priv' });
    const streamToken = new ServerActionStreamToken<{ text: string }, { step: number }>({ actionName: 'tick' });
    const customToken = new ServerActionToken<{ text: string }, { echoed: string }>({ actionName: 'custom' });
    let actionCalls = 0;

    @DiServerAction(pingToken)
    class OpenPingAction extends ServerAction<{ text: string }, { echoed: string }> {
      authorize(): boolean {
        return true;
      }

      createSchema({ builder }: ICreateSchema): z.ZodType<{ text: string }> {
        return builder.object({ text: builder.string() });
      }

      action({ input }: IServerActionPayload<{ text: string }>): Promise<{ echoed: string }> {
        actionCalls += 1;
        return Promise.resolve({ echoed: input.text });
      }
    }

    @DiServerAction(privToken)
    class PrivatePingAction extends ServerAction<{ text: string }, { echoed: string }> {
      authorize({ caller }: IServerActionAccess<{ text: string }>): boolean {
        return caller !== null;
      }

      createSchema({ builder }: ICreateSchema): z.ZodType<{ text: string }> {
        return builder.object({ text: builder.string() });
      }

      action({ input }: IServerActionPayload<{ text: string }>): Promise<{ echoed: string }> {
        actionCalls += 1;
        return Promise.resolve({ echoed: input.text });
      }
    }

    @DiServerStreamAction(streamToken)
    class TickStreamAction extends ServerStreamAction<{ text: string }, { step: number }> {
      authorize(): boolean {
        return true;
      }

      createSchema({ builder }: ICreateSchema): z.ZodType<{ text: string }> {
        return builder.object({ text: builder.string() });
      }

      stream({ emit }: IServerStreamPayload<{ text: string }, { step: number }>): Promise<void> {
        actionCalls += 1;
        emit({ step: 1 });
        return Promise.resolve();
      }
    }

    class BrokenCustomSerializer extends ServerSerializer {
      constructor() {
        super('broken');
      }

      parse(): Promise<object> {
        return Promise.reject(new SyntaxError('bad custom syntax'));
      }

      serializeIntoString(body: object): Promise<{ contentType: string; serializerName: string; content: string }> {
        return Promise.resolve({ content: JSON.stringify(body), contentType: 'application/json', serializerName: 'broken' });
      }
    }

    @DiServerAction(customToken)
    class CustomSerializerAction extends ServerAction<{ text: string }, { echoed: string }> {
      override customSerializer(): ServerSerializer {
        return new BrokenCustomSerializer();
      }

      authorize(): boolean {
        return true;
      }

      createSchema({ builder }: ICreateSchema): z.ZodType<{ text: string }> {
        return builder.object({ text: builder.string() });
      }

      action({ input }: IServerActionPayload<{ text: string }>): Promise<{ echoed: string }> {
        actionCalls += 1;
        return Promise.resolve({ echoed: input.text });
      }
    }

    @DiServerEndpoint('hook')
    class HookEndpoint extends ServerEndpoint {
      authorize(): boolean {
        return true;
      }

      handle({ request }: IServerEndpointCall): Promise<Response> {
        return Promise.resolve(Response.json({ method: request.method }));
      }
    }

    // JsonServerSerializer throws 400 ServerActionInvariantError on empty/malformed JSON
    const serializer = new JsonServerSerializer();
    await expect(serializer.parse(new Request('https://site.test/x', { method: 'POST', body: '' })))
      .rejects.toMatchObject({ appErrorType: 'INVALID_JSON', status: 400 });
    await expect(serializer.parse(new Request('https://site.test/x', { method: 'POST', body: '   ' })))
      .rejects.toMatchObject({ appErrorType: 'INVALID_JSON', status: 400 });
    await expect(serializer.parse(new Request('https://site.test/x', { method: 'POST', body: '{broken' })))
      .rejects.toMatchObject({ appErrorType: 'INVALID_JSON', status: 400 });
    expect(await serializer.parse(new Request('https://site.test/x', { method: 'POST', body: '{"text":"hi"}' })))
      .toEqual({ text: 'hi' });

    const emitted: unknown[] = [];
    const env = {
      TELEMETRY: {
        emit: (events: readonly unknown[]) => {
          emitted.push(...events);
        },
      },
    };
    const runner = new ServerSideRunner([OpenPingAction, PrivatePingAction, TickStreamAction, CustomSerializerAction, HookEndpoint]);

    // Non-POST methods on actions and stream actions -> 405 Allow: POST, never executed, no action.error
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      for (const action of ['ping', 'tick']) {
        const init: RequestInit = method === 'GET' || method === 'HEAD'
          ? { method }
          : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'ok' }) };
        const res = await runner.fetch(new Request(`https://site.test/api/server-action/a@1.0.0/b/server/${action}`, init), env);
        expect(res.status, `${method} ${action} -> 405`).toBe(405);
        expect(res.headers.get('allow')).toBe('POST');
        expect((await res.json()).error.code).toBe('METHOD_NOT_ALLOWED');
      }
    }
    expect(actionCalls).toBe(0);

    // Empty and malformed JSON (both open and anonymous private action) -> 400 INVALID_JSON, never 500
    for (const body of ['', '   ', '{broken']) {
      for (const action of ['ping', 'priv', 'tick']) {
        const res = await runner.fetch(new Request(`https://site.test/api/server-action/a@1.0.0/b/server/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }), env);
        expect(res.status, `POST ${action} body=${JSON.stringify(body)} -> 400`).toBe(400);
        expect((await res.json()).error.code).toBe('INVALID_JSON');
      }
    }

    // Custom serializer SyntaxError -> 400 INVALID_JSON
    const customRes = await runner.fetch(new Request('https://site.test/api/server-action/a@1.0.0/b/server/custom', {
      method: 'POST',
      body: 'anything',
    }), env);
    expect(customRes.status).toBe(400);
    expect((await customRes.json()).error.code).toBe('INVALID_JSON');

    expect(actionCalls).toBe(0);
    expect(emitted).toEqual([]);

    // DESCRIBE_HEADER (GET) and ServerEndpoint (GET/PUT/DELETE) keep working
    const descRes = await runner.fetch(new Request('https://site.test/describe', {
      method: 'GET',
      headers: { [DESCRIBE_HEADER]: '1' },
    }), env);
    expect(descRes.status).toBe(200);

    const epHeader = HostContextCodec.encodeEndpoint({ address: 'hook', pattern: '/hook', params: {}, handler: 'hook', settings: {} });
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const epRes = await runner.fetch(new Request('https://site.test/hook', {
        method,
        headers: { [ENDPOINT_HEADER]: epHeader },
      }), env);
      expect(epRes.status).toBe(200);
      expect(await epRes.json()).toEqual({ method });
    }
  });
});
