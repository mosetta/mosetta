// Internal host and test-harness seams for `@mosetta/server-action`.
// Not part of the public Author SDK — no semver stability guarantee for external tiles.

export {
  EXECUTION_ENV_TOKEN,
} from './core/executionEnv';
export type { TExecutionEnv, TExecutionEnv as ExecutionEnv } from './core/executionEnv';

export {
  ACTION_CACHE_ELEMENT_ID,
  ACTION_CACHE_HEAD_KEY,
  seedManagerFromDocument,
  SsrActionRecorder,
  SSR_ACTION_RECORDER_TOKEN,
} from './client/ssrRecorder';
export type { TActionCacheEntry } from './client/ssrRecorder';

export {
  __createSyntheticServerActionToken,
  __createSyntheticServerEndpointToken,
} from './server/definitions';

export {
  CALLER_OUTBOUND_BINDING,
  CallerFetchError,
} from './core/callerFetch';
export type { ICallerFetch } from './core/callerFetch';

export {
  CODE_IO_BINDING,
  PERSONAL_MEMORY_BINDING,
  PLATFORM_BINDING,
} from './core/privatePorts';

export {
  PersonalMemoryClient,
  PersonalMemoryError,
  PERSONAL_MEMORY_TOKEN,
} from './core/personalMemory';
export type { IPersonalMemory } from './core/personalMemory';

export {
  PROVIDER_ORIGIN_TOKEN,
  PROVIDERS_TOKEN,
  SecretsAdapter,
  TILE_HOSTS_TOKEN,
  tileHostBasesOf,
} from './server/tokens';

export {
  PLATFORM_CONTROL_ORIGIN,
  PLATFORM_TOKEN,
  PlatformControlError,
  PlatformOperations,
  platformOf,
} from './server/platform';

export { createPlatformStartSchemas } from './server/platformStart';
export type { IPlatformStartSchemas, TPlatformStartCommand, TPlatformStartInput } from './server/platformStart';

export {
  CODE_IO_ERROR,
  CODE_IO_META,
  CODE_IO_ORIGIN,
  CodeIoRefused,
  CodeIoSession,
  CodeIoStore,
} from './server/codeIo';

export { databaseOf, parameterOf } from './server/database';
export { ServiceDescriber } from './server/describe';
export { ServerActionStreamResponder, ServerRequestScope, ServerSideRunner } from './server/runtime';
export { ZodJsonSchemaConverter } from './server/jsonSchema';
