import { McpToolError } from '../errors';
import {
  MCP_PATH,
  MCP_PROTOCOL_VERSIONS,
  McpProtocolServer,
  McpToolPictures,
  PICTURES,
} from './mcpServer';
import type {
  IMcpRpcAnswer,
  IMcpServer,
  IMcpTool,
  IMcpToolAnnotations,
  IMcpToolResult,
  IToolPicture,
  TMcpRpcId,
  TMcpToolContent,
} from './mcpServer';

export {
  MCP_PATH,
  MCP_PROTOCOL_VERSIONS,
  McpProtocolServer,
  McpToolError,
  McpToolPictures,
  PICTURES,
};

export type {
  IMcpRpcAnswer,
  IMcpServer,
  IMcpTool,
  IMcpToolAnnotations,
  IMcpToolResult,
  IToolPicture,
  TMcpRpcId,
  TMcpToolContent,
};

/** @deprecated Use `McpToolPictures.picturesOf` instead. */
export function picturesOf(value: unknown): readonly IToolPicture[] {
  return McpToolPictures.picturesOf(value);
}

/** @deprecated Use `McpToolPictures.base64Of` instead. */
export function base64Of(bytes: ArrayBuffer): string {
  return McpToolPictures.base64Of(bytes);
}

/** @deprecated Use `McpProtocolServer.callTool` instead. */
export function callTool(tool: IMcpTool, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult> {
  return McpProtocolServer.callTool(tool, args);
}

/** @deprecated Use `new McpProtocolServer(server).serve(request)` instead. */
export function serveMcp(request: Request, server: IMcpServer): Promise<Response> {
  return new McpProtocolServer(server).serve(request);
}
