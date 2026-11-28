import { AppError } from '@mosetta/core';
import type { TAppErrorExposure } from '@mosetta/core';
import { PageEditError as McpToolError } from '@mosetta/content/pageEdits';

/** Failure reported to the model as a structured tool result (`isError: true`), not a protocol error. */
export { McpToolError };

export type TMcpProtocolErrorCode
  = | 'MCP_CATALOG_UNAVAILABLE'
    | 'MCP_PROTOCOL_ERROR';

export interface IMcpProtocolErrorOptions {
  readonly code?: TMcpProtocolErrorCode;
  readonly status?: number;
  readonly exposure?: TAppErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/**
 * Domain error for MCP server and platform-side protocol failures. Extends `AppError`
 * so boundary gates can distinguish public vs internal failures safely.
 */
export class McpProtocolError extends AppError {
  constructor(message: string, options: IMcpProtocolErrorOptions = {}) {
    super({
      appErrorType: options.code ?? 'MCP_PROTOCOL_ERROR',
      message,
      status: options.status ?? 500,
      exposure: options.exposure ?? 'internal',
      publicMessage: options.publicMessage,
      retryable: options.retryable,
      details: options.details,
      parentError: options.parentError,
    });
  }

  static catalogUnavailable(status: number, parentError?: Error): McpProtocolError {
    return new McpProtocolError(`the platform's catalog: ${status}`, {
      code: 'MCP_CATALOG_UNAVAILABLE',
      status: 502,
      exposure: 'internal',
      publicMessage: 'The platform catalog is temporarily unavailable',
      retryable: true,
      parentError,
    });
  }
}
