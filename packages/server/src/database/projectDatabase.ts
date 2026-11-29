// Portable project database grant helpers and SQLite parameter normalization.
// The runtime-specific DurableObject and WorkerEntrypoint shells live in `@mosetta/workerd/database`.
import { DatabaseParameterError } from '../errors';
import type { TDatabaseGrant } from '../factory/shared';
import type { IHostContext } from '../storeCapability';

/** whose database a stub reaches: the project it was granted to (props stay on the host's side) */
export interface IDatabaseGrantProps {
  readonly project: string;
}

/** a parameter as SQLite takes it: null, a number, a string, bytes; a boolean as 1 or 0 */
export function sqliteParameterOf(value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'string') return value;
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  throw new DatabaseParameterError(`a parameter may be null, a number, a string, a boolean or bytes — not ${typeof value}`);
}

/**
 * The runner's database grant for one project: a stub through `ctx.exports` (the capability
 * offered as `DatabaseCapability`). None where the Worker does not offer it (node, tests), or
 * where the host serves no project it knows.
 */
export function databaseThrough(ctx: IHostContext | undefined, projectId: string | null | undefined): TDatabaseGrant | undefined {
  const entrypoint = ctx?.exports?.DatabaseCapability as ((options: { props: IDatabaseGrantProps }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return () => entrypoint({ props: { project: projectId } });
}
