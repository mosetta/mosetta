import { SingleDiToken } from '@mosetta/di';

/** @internal Host execution environment (`'browser' | 'server'`). */
export type TExecutionEnv = 'browser' | 'server';

/** @internal DI token carrying the current host execution environment. */
export const EXECUTION_ENV_TOKEN = new SingleDiToken<TExecutionEnv>('@mosetta/server-action/execution-env');
