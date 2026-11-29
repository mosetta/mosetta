// Pure Web-API (fetch) entrypoint for sqld / libsql-server Hrana HTTP v2 (`/v2/pipeline`).
// Zero Node.js built-in imports: runs identically in Node.js, workerd, Deno, and edge runtimes.
export {
  HranaError,
  SqliteHttpError,
  SqliteMigrationError,
  SqliteValidationError,
} from './errors';
export type {
  IHranaErrorOptions,
  ISqliteMigrationErrorOptions,
  ISqliteValidationErrorOptions,
} from './errors';
export { HranaValueCodec } from './hranaCodec';
export { HranaDatabaseRpc, HranaSqlDatabase, HranaStatement } from './hranaDatabase';
export type { IHranaStatementConfig } from './hranaDatabase';
export { HranaNamespacePool } from './hranaNamespacePool';
export { HranaShardRouter } from './hranaShardRouter';
export type { IHranaShardEndpoint, IHranaShardRouterOptions } from './hranaShardRouter';
export { HranaPipelineClient } from './hranaPipelineClient';
export { HranaUrlBuilder } from './hranaProtocol';
export type {
  IHranaBatchResult,
  IHranaBatchStep,
  IHranaClientConfig,
  IHranaCol,
  IHranaErrorPayload,
  IHranaNamespacePoolConfig,
  IHranaNamespaceProvisionResult,
  IHranaPipelineRequest,
  IHranaPipelineResponse,
  IHranaStmt,
  IHranaStmtResult,
  THranaBatchCond,
  THranaStreamRequest,
  THranaStreamResponse,
  THranaStreamResult,
  THranaValue,
} from './hranaProtocol';
