// `mosetta mcp`: an installation's MCP over stdio, signed in with the CLI's own sign-in — each line
// forwarded in order, the answers out a line each (JSON or an event stream), the session and the
// protocol carried along, a missing or refused sign-in answered with how to sign in.
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { answersOf, apiOfCabinet, bridgeMcp } from '../../cli/src/mcp.mjs';

async function run(lines: string[], respond: (body: Record<string, unknown>, headers: Headers) => Response, token: () => string | null = () => 't-1') {
  const input = new PassThrough();
  const output = new PassThrough();
  const out: unknown[] = [];
  const asked: { body: Record<string, unknown>; headers: Headers }[] = [];
  output.on('data', (chunk: Buffer) => chunk.toString().split('\n').filter(Boolean).forEach((line) => out.push(JSON.parse(line))));
  const fetchImpl = ((_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    asked.push({ body, headers });
    return Promise.resolve(respond(body, headers));
  }) as unknown as typeof fetch;
  const done = bridgeMcp({ api: 'https://api.example.org', token, signIn: 'mosetta login --cabinet https://example.org', input, output, log: () => undefined, fetchImpl });
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  await done;
  return { out, asked };
}

describe('mosetta mcp', () => {
  it('forwards in order with the CLI\'s token, carries the session and protocol, reads JSON and event streams', async () => {
    const { out, asked } = await run([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      'not json',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    ], (body) => {
      if (body.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'mosetta' } } }), { headers: { 'mcp-session-id': 's-9' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [] } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    });
    expect(out).toEqual([
      { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'mosetta' } } },
      { jsonrpc: '2.0', id: 2, result: { tools: [] } },
    ]);
    expect(asked.map((a) => a.body.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    expect(asked[0].headers.get('authorization')).toBe('Bearer t-1');
    expect(asked[2].headers.get('mcp-session-id')).toBe('s-9');
    expect(asked[2].headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  it('no sign-in, or a refused one: the request answered with how to sign in', async () => {
    const none = await run([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })], () => new Response('{}'), () => null);
    expect(none.out).toEqual([{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'not signed in — run: mosetta login --cabinet https://example.org' } }]);
    const refused = await run([JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })], () => new Response('{"error":"unauthorized"}', { status: 401 }));
    expect((refused.out[0] as { error: { message: string } }).error.message).toMatch(/refused the sign-in.*mosetta login/);
  });

  it('an installation\'s API by its cabinet; an event stream read whole', () => {
    expect(apiOfCabinet('https://platform.mosetta.dev')).toBe('https://api.mosetta.dev');
    expect(answersOf('data: {"id":1}\n\ndata: [{"id":2},{"id":3}]\n')).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(answersOf('')).toEqual([]);
    expect(() => apiOfCabinet('https://untrusted.test')).toThrow('never guessed');
  });
});
