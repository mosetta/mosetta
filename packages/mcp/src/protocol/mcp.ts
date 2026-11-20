import type { IPerson } from '@mosetta/tenancy';
import { IdentityError } from '@mosetta/identity';
import { apiIdentityFailure } from '@mosetta/auth-service/consumer';
import { PageEditError as McpToolError } from '@mosetta/content/pageEdits';

// THE PLATFORM AS AN ASSISTANT'S TOOLBOX: the Model Context Protocol over Streamable HTTP, as much
// of it as tools need — stateless, one JSON answer per POST, no stream the server opens itself.
// Who calls is a signed Mosetta access pass in Authorization, checked by the common identity service
// before any message is read; the tools then act as that person, never as the platform.
//
//   POST /mcp  {"jsonrpc":"2.0","id":1,"method":"tools/list"}  →  {"jsonrpc":"2.0","id":1,"result":{"tools":[…]}}

export const MCP_PATH = '/mcp';

/** the protocol revisions spoken here, newest first — a client asking for another gets the newest */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export interface IMcpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface IMcpTool {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  /** JSON Schema of the arguments */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: IMcpToolAnnotations;
  call(args: Readonly<Record<string, unknown>>): Promise<unknown>;
}

/** a picture a tool shows besides its answer (a screenshot), kept at a public address */
export interface IToolPicture {
  readonly url: string;
  readonly caption: string;
  readonly type: string;
  readonly bytes: ArrayBuffer;
}

/**
 * Where a tool's answer carries its pictures: a key no JSON shows — the answer's text names their
 * addresses, the pictures themselves go to the model as pictures.
 */
export const PICTURES: unique symbol = Symbol('pictures');

export const picturesOf = (value: unknown): readonly IToolPicture[] => {
  const held = typeof value === 'object' && value !== null ? (value as { [PICTURES]?: unknown })[PICTURES] : undefined;
  return Array.isArray(held) ? held as IToolPicture[] : [];
};

export function base64Of(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** a failure the tool reports to the model as its result (isError) — not a protocol error */
export { McpToolError };

export interface IMcpServer {
  readonly name: string;
  readonly version: string;
  /** what the model is told about the server as a whole, once, at initialization */
  readonly instructions?: string;
  /** A request-local, bearer-only consumer; no cookie or legacy registry fallback. */
  authenticate(request: Request): Promise<IPerson>;
  /** the tools, bound to the person the token stands for and the request that carried it */
  tools(caller: IPerson, request: Request): readonly IMcpTool[];
}

// JSON-RPC 2.0 error codes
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

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const idOf = (value: unknown): TId | undefined => (typeof value === 'string' || typeof value === 'number' || value === null ? value : undefined);

/** a tool's answer as the protocol carries it: text the model reads, and the pictures it sees */
function asResult(value: unknown, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const pictures = picturesOf(value).map((picture) => ({ type: 'image', data: base64Of(picture.bytes), mimeType: picture.type }));
  return { content: [{ type: 'text', text }, ...pictures], ...(isError ? { isError: true } : {}) };
}

/** a tool called: its answer as the protocol carries it — a refusal or a failure said as an error result */
export async function callTool(tool: IMcpTool, args: Record<string, unknown>) {
  try {
    return asResult(await tool.call(args));
  } catch (e) {
    if (e instanceof IdentityError) throw e;
    if (e instanceof McpToolError) return asResult(e.details === undefined ? e.message : { error: e.message, details: e.details }, true);
    console.error(`mcp: tool ${tool.name} failed`, e);
    return asResult(`${tool.name} failed on the platform's side: ${(e as Error).message}`, true);
  }
}

/** the answer to one message; null — nothing to answer (a notification, or a client's response) */
async function answer(message: unknown, server: IMcpServer, tools: readonly IMcpTool[]): Promise<IRpcAnswer | null> {
  if (!isObject(message) || message.jsonrpc !== '2.0') return failure(isObject(message) ? idOf(message.id) ?? null : null, INVALID_REQUEST, 'not a JSON-RPC 2.0 message');
  if (typeof message.method !== 'string') return null;
  const id = idOf(message.id);
  if (id === undefined) return null;
  const params = isObject(message.params) ? message.params : {};
  switch (message.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: server.name, version: server.version },
          ...(server.instructions ? { instructions: server.instructions } : {}),
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map((tool) => ({
            name: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          })),
        },
      };
    case 'tools/call': {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return failure(id, INVALID_PARAMS, `no tool ${typeof params.name === 'string' ? params.name : '(unnamed)'}`);
      return { jsonrpc: '2.0', id, result: await callTool(tool, isObject(params.arguments) ? params.arguments : {}) };
    }
    default:
      return failure(id, METHOD_NOT_FOUND, `${message.method} is not served here`);
  }
}

async function serveAuthenticatedMcp(request: Request, server: IMcpServer): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const caller = await server.authenticate(request);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, failure(null, PARSE_ERROR, 'the body is not JSON'));
  }
  const batch = Array.isArray(body);
  const messages: unknown[] = batch ? body as unknown[] : [body];
  if (!messages.length) return json(400, failure(null, INVALID_REQUEST, 'an empty batch'));
  const tools = server.tools(caller, request);
  const answers = (await Promise.all(messages.map((m) => answer(m, server, tools)))).filter((a): a is IRpcAnswer => a !== null);
  // notifications and responses only: accepted, nothing to say
  if (!answers.length) return new Response(null, { status: 202 });
  return json(200, batch ? answers : answers[0]);
}

export async function serveMcp(request: Request, server: IMcpServer): Promise<Response> {
  try {
    return await serveAuthenticatedMcp(request, server);
  } catch (error) {
    const failed = apiIdentityFailure(error, request);
    if (failed) return failed;
    throw error;
  }
}
