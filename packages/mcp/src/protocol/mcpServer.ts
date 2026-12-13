import { MAX_BATCH_MESSAGES, MAX_PARALLEL_CALLS, McpRequestTooLarge, readMessages } from './mcpRequest';
import { Errors } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import type { IPerson } from '@mosetta/tenancy';
import { IdentityError } from '@mosetta/identity';
import { apiIdentityFailure } from '@mosetta/auth-service/consumer';
import { ProjectTools } from './projectTools';
import type { IMcpCatalog } from './projectTools';
import { McpToolError } from '../errors';

// THE PLATFORM AS AN ASSISTANT'S TOOLBOX: the Model Context Protocol over Streamable HTTP, as much
// of it as tools need — stateless, one JSON answer per POST, no stream the server opens itself.
// Who calls is a signed Mosetta access pass in Authorization, checked by the common identity service
// before any message is read; the tools then act as that person, never as the platform.
//
//   POST /mcp  {"jsonrpc":"2.0","id":1,"method":"tools/list"}  →  {"jsonrpc":"2.0","id":1,"result":{"tools":[…]}}

export const MCP_PATH = '/mcp';

/** The protocol revisions spoken here, newest first — a client asking for another gets the newest. */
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

/** A picture a tool shows besides its answer (a screenshot), kept at a public address. */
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

export interface IMcpServer {
  readonly name: string;
  readonly version: string;
  /** What the model is told about the server as a whole, once, at initialization. */
  readonly instructions?: string;
  /** A request-local, bearer-only consumer; no cookie or legacy registry fallback. */
  authenticate(request: Request): Promise<IPerson>;
  /** The tools, bound to the person the token stands for and the request that carried it. */
  tools(caller: IPerson, request: Request): readonly IMcpTool[] | IMcpCatalog;
}

export type TMcpToolContent
  = | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export interface IMcpToolResult {
  readonly content: readonly TMcpToolContent[];
  readonly isError?: boolean;
}

export type TMcpRpcId = string | number | null;

export interface IMcpRpcAnswer {
  readonly jsonrpc: '2.0';
  readonly id: TMcpRpcId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

// JSON-RPC 2.0 error codes
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const BASE64_CHUNK_SIZE = 0x8000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcIdOf(value: unknown): TMcpRpcId | undefined {
  return typeof value === 'string' || typeof value === 'number' || value === null ? value : undefined;
}

function rpcFailure(id: TMcpRpcId, code: number, message: string): IMcpRpcAnswer {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function jsonResponse(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

/**
 * Pure helpers for extracting hidden `PICTURES` attachments from tool results
 * and encoding their bytes as base64 for MCP image content blocks.
 */
export class McpToolPictures {
  static picturesOf(value: unknown): readonly IToolPicture[] {
    const held = typeof value === 'object' && value !== null
      ? (value as { [PICTURES]?: unknown })[PICTURES]
      : undefined;
    return Array.isArray(held) ? held as IToolPicture[] : [];
  }

  static base64Of(bytes: ArrayBuffer): string {
    const view = new Uint8Array(bytes);
    let binary = '';
    for (let at = 0; at < view.length; at += BASE64_CHUNK_SIZE) {
      binary += String.fromCharCode(...view.subarray(at, at + BASE64_CHUNK_SIZE));
    }
    return btoa(binary);
  }
}

/**
 * Stateless JSON-RPC 2.0 server for the Model Context Protocol over Streamable HTTP.
 * Authenticates each POST via the configured bearer consumer, dispatches single or batched
 * messages, and translates tool/platform errors at the boundary via `ErrorGate`.
 */
export class McpProtocolServer {
  constructor(private readonly server: IMcpServer) {}

  /** Converts a tool's return value (and attached pictures) into an MCP tool result envelope. */
  static asResult(value: unknown, isError = false): IMcpToolResult {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const pictures: TMcpToolContent[] = McpToolPictures.picturesOf(value).map((picture) => ({
      type: 'image',
      data: McpToolPictures.base64Of(picture.bytes),
      mimeType: picture.type,
    }));
    return {
      content: [{ type: 'text', text }, ...pictures],
      ...(isError ? { isError: true } : {}),
    };
  }

  /** Executes a single MCP tool, preserving identity errors and translating tool/platform failures. */
  static async callTool(tool: IMcpTool, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult> {
    try {
      return McpProtocolServer.asResult(await tool.call(args));
    } catch (caught) {
      if (caught instanceof IdentityError) throw caught;
      if (caught instanceof McpToolError) {
        return McpProtocolServer.asResult(
          caught.details === undefined ? caught.message : { error: caught.message, details: caught.details },
          true,
        );
      }
      const normalized = ErrorGate.normalize(caught, 'internal error');
      console.error(`mcp: tool ${tool.name} failed`, normalized.cause);
      const summary = `${tool.name} failed on the platform's side: ${normalized.payload.message}`;
      return McpProtocolServer.asResult(
        normalized.payload.details === undefined ? summary : { error: summary, details: normalized.payload.details },
        true,
      );
    }
  }

  /** Serves one HTTP request to the MCP endpoint, mapping `IdentityError` to HTTP auth failures. */
  async serve(request: Request): Promise<Response> {
    try {
      return await this.serveAuthenticated(request);
    } catch (caught) {
      const failed = apiIdentityFailure(caught, request);
      if (failed) return failed;
      throw Errors.toError(caught);
    }
  }

  /** Answers a single JSON-RPC 2.0 message, or returns `null` for notifications and client responses. */
  async answer(message: unknown, tools: readonly IMcpTool[] | ProjectTools): Promise<IMcpRpcAnswer | null> {
    if (!isRecord(message) || message.jsonrpc !== '2.0') {
      const id = isRecord(message) ? (rpcIdOf(message.id) ?? null) : null;
      return rpcFailure(id, INVALID_REQUEST, 'not a JSON-RPC 2.0 message');
    }
    if (typeof message.method !== 'string') return null;
    const id = rpcIdOf(message.id);
    if (id === undefined) return null;
    const params = isRecord(message.params) ? message.params : {};
    return this.dispatchMethod({ id, method: message.method, params }, tools instanceof ProjectTools ? await tools.resolve(message.method, params) : tools);
  }

  private async serveAuthenticated(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    const caller = await this.server.authenticate(request);

    let body: unknown;
    try {
      body = await readMessages(request);
    } catch (error) {
      if (error instanceof McpRequestTooLarge) return jsonResponse(413, rpcFailure(null, INVALID_REQUEST, 'MCP request exceeds 16 MiB'));
      // fallback: malformed JSON body is reported as a JSON-RPC parse error
      return jsonResponse(400, rpcFailure(null, PARSE_ERROR, 'the body is not JSON'));
    }

    const batch = Array.isArray(body);
    const messages: unknown[] = batch ? body as unknown[] : [body];
    if (!messages.length) {
      return jsonResponse(400, rpcFailure(null, INVALID_REQUEST, 'an empty batch'));
    }

    if (messages.length > MAX_BATCH_MESSAGES) return jsonResponse(413, rpcFailure(null, INVALID_REQUEST, 'MCP batch exceeds 32 messages'));
    const catalog = this.server.tools(caller, request);
    const tools = 'palettes' in catalog ? new ProjectTools(catalog, new URL(request.url).searchParams.get('site')) : catalog;
    const results: (IMcpRpcAnswer | null)[] = Array.from({ length: messages.length }, () => null);
    let next = 0;
    const run = async (): Promise<void> => {
      while (next < messages.length) {
        const index = next++;
        results[index] = await this.answer(messages[index], tools);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_CALLS, messages.length) }, run));
    const answers = results.filter((entry): entry is IMcpRpcAnswer => entry !== null);
    // Notifications and responses only: accepted, nothing to say.
    if (!answers.length) return new Response(null, { status: 202 });
    return jsonResponse(200, batch ? answers : answers[0]);
  }

  private dispatchMethod(
    request: { readonly id: TMcpRpcId; readonly method: string; readonly params: Readonly<Record<string, unknown>> },
    tools: readonly IMcpTool[],
  ): Promise<IMcpRpcAnswer> | IMcpRpcAnswer {
    const { id, method, params } = request;
    switch (method) {
      case 'initialize':
        return this.handleInitialize(id, params);
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return this.handleToolsList(id, tools);
      case 'tools/call':
        return this.handleToolsCall(id, params, tools);
      default:
        return rpcFailure(id, METHOD_NOT_FOUND, `${method} is not served here`);
    }
  }

  private handleInitialize(id: TMcpRpcId, params: Readonly<Record<string, unknown>>): IMcpRpcAnswer {
    const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: this.server.name, version: this.server.version },
        ...(this.server.instructions ? { instructions: this.server.instructions } : {}),
      },
    };
  }

  private handleToolsList(id: TMcpRpcId, tools: readonly IMcpTool[]): IMcpRpcAnswer {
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
  }

  private async handleToolsCall(
    id: TMcpRpcId,
    params: Readonly<Record<string, unknown>>,
    tools: readonly IMcpTool[],
  ): Promise<IMcpRpcAnswer> {
    const tool = tools.find((candidate) => candidate.name === params.name);
    if (!tool) {
      return rpcFailure(id, INVALID_PARAMS, `no tool ${typeof params.name === 'string' ? params.name : '(unnamed)'}`);
    }
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    return { jsonrpc: '2.0', id, result: await McpProtocolServer.callTool(tool, toolArgs) };
  }
}
