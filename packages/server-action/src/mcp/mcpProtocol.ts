import { Errors } from '@mosetta/core';

/** the protocol revisions spoken here, newest first — a client asking for another gets the newest */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export interface IMcpTool {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  /** JSON Schema of the arguments — an object */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

/** a part of a tool's answer: words the model reads, or a picture it sees */
export type TMcpContent
  = | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

/** a tool's answer as the protocol carries it */
export interface IMcpToolResult {
  readonly content: readonly TMcpContent[];
  readonly isError?: boolean;
}

export interface IMcpServer {
  /** the name the assistant shows the connector by */
  readonly name: string;
  /** what the assistant is told about the server, once, at the handshake */
  readonly instructions?: string | (() => Promise<string | undefined>);
  tools(): Promise<readonly IMcpTool[]>;
  /** whether a tool of this name is served — without listing every one, where the server can tell */
  has?(name: string): Promise<boolean>;
  call(name: string, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult>;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type TId = string | number | null;

interface IRpcAnswer {
  readonly jsonrpc: '2.0';
  readonly id: TId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

const failure = (id: TId, code: number, message: string): IRpcAnswer => ({ jsonrpc: '2.0', id, error: { code, message } });

export const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const idOf = (value: unknown): TId | undefined => (typeof value === 'string' || typeof value === 'number' || value === null ? value : undefined);

/** a tool's answer of plain text */
export const textResult = (text: string, isError = false): IMcpToolResult => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
});

/** Dispatches stateless JSON-RPC 2.0 MCP requests against an `IMcpServer`. */
export class McpRpcDispatcher {
  static async serve(request: Request, server: IMcpServer): Promise<Response> {
    if (request.method !== 'POST') return json(405, { error: 'MCP is spoken here by POST' }, { allow: 'POST' });
    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      // fallback: malformed JSON returns JSON-RPC parse error
      return json(400, failure(null, PARSE_ERROR, 'the body is not JSON'));
    }
    if (Array.isArray(body)) {
      const answers = (await Promise.all(body.map((m) => McpRpcDispatcher.answer(m, server)))).filter((a): a is IRpcAnswer => a !== null);
      return answers.length ? json(200, answers) : new Response(null, { status: 202 });
    }
    const one = await McpRpcDispatcher.answer(body, server);
    return one ? json(200, one) : new Response(null, { status: 202 });
  }

  private static async handleInitialize(
    id: TId,
    params: Record<string, unknown>,
    server: IMcpServer,
  ): Promise<IRpcAnswer> {
    const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const instructions = typeof server.instructions === 'function'
      ? await server.instructions().catch(() => undefined)
      : server.instructions;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: server.name, version: '1' },
        ...(instructions ? { instructions } : {}),
      },
    };
  }

  private static async handleToolCall(
    id: TId,
    params: Record<string, unknown>,
    server: IMcpServer,
  ): Promise<IRpcAnswer> {
    const name = typeof params.name === 'string' ? params.name : null;
    const served = name !== null && (server.has ? await server.has(name) : (await server.tools()).some((t) => t.name === name));
    if (!served) return failure(id, INVALID_PARAMS, `no tool ${String(params.name)} here`);
    const args = isPlainObject(params.arguments) ? params.arguments : {};
    try {
      return { jsonrpc: '2.0', id, result: await server.call(name, args) };
    } catch (caught) {
      return { jsonrpc: '2.0', id, result: textResult(`${name} failed on the site's side: ${Errors.toError(caught).message}`, true) };
    }
  }

  private static async answer(message: unknown, server: IMcpServer): Promise<IRpcAnswer | null> {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      return failure(isPlainObject(message) ? idOf(message.id) ?? null : null, INVALID_REQUEST, 'not a JSON-RPC 2.0 message');
    }
    if (typeof message.method !== 'string') return null;
    const id = idOf(message.id);
    if (id === undefined) return null;
    const params = isPlainObject(message.params) ? message.params : {};
    switch (message.method) {
      case 'initialize':
        return McpRpcDispatcher.handleInitialize(id, params, server);
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: await server.tools() } };
      case 'tools/call':
        return McpRpcDispatcher.handleToolCall(id, params, server);
      default:
        return failure(id, METHOD_NOT_FOUND, `${message.method} is not spoken here`);
    }
  }
}

/**
 * An MCP request answered: JSON-RPC over POST, a JSON answer for each message, 202 for notifications.
 *
 * @deprecated Use McpRpcDispatcher.serve(...) instead.
 */
export async function serveMcp(request: Request, server: IMcpServer): Promise<Response> {
  return McpRpcDispatcher.serve(request, server);
}

/** where an assistant learns how to sign in for this address (RFC 9728 — the site's host serves it) */
export const resourceMetadataOf = (url: URL): string => `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`;

/** the answer to an assistant nobody signed in for: 401, naming where to sign in */
export const signInFirst = (request: Request): Response => json(401, { error: 'sign in to use this address' }, {
  'www-authenticate': `Bearer resource_metadata="${resourceMetadataOf(new URL(request.url))}"`,
});
