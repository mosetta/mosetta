/**
 * @doc Database helpers for server actions
 *
 * `@mosetta/db-kit` provides reusable data-layer helpers built directly on Mosetta's portable
 * `IDatabase` and `CallerFetchError` contracts: `DocumentCollection<T>` for optimistic-locking
 * project-scoped JSON documents with `O(1)` batch reads (`json_each`), `paginateCursor()` for
 * `limit + 1` base64url cursor pagination with zero `OFFSET`, and `ActionErrors` /
 * `withStoreErrors()` for structured action error boundaries.
 */

/**
 * @topic DocumentCollection
 *
 * `DocumentCollection<T>` manages a project-scoped table `(project_id, id, revision, data_json)`
 * with an automatic schema migration, optional extra indexed columns, and an optional custom codec.
 * `getMany(projectId, ids)` fetches arbitrary batch sizes (including >1,000 IDs) in a single SQL
 * roundtrip via `IN (SELECT value FROM json_each(?))`. `save(projectId, item)` enforces optimistic
 * concurrency (`WHERE revision = ?`, incrementing to `revision + 1`) and throws a deterministic
 * `409` `CallerFetchError` on conflict.
 */

/**
 * @topic Cursor pagination and action errors
 *
 * `paginateCursor()` fetches `limit + 1` rows without `OFFSET`, clamps caller limits safely, and
 * encodes opaque UTF-8 base64url cursors. `ActionErrors` constructs typed `400`, `403`, `404`,
 * `409`, `412`, and `503` `CallerFetchError` instances, while `withStoreErrors()` preserves
 * already-thrown `CallerFetchError` instances and maps unexpected database failures to `503`.
 */

/**
 * @example Storing versioned documents in a ServerAction
 *
 * ```ts
 * import { DocumentCollection } from '@mosetta/db-kit';
 * import type { IDatabase } from '@mosetta/server-action/server';
 *
 * interface IFlag {
 *   id: string;
 *   revision: number;
 *   enabled: boolean;
 * }
 *
 * const flags = new DocumentCollection<IFlag>(db, { table: 'feature_flags' });
 * const created = await flags.save('proj-1', { id: 'dark-mode', revision: 0, enabled: true });
 * const batch = await flags.getMany('proj-1', ['dark-mode']);
 * const page = await flags.list('proj-1', { limit: 20 });
 * ```
 */

export { ActionErrors, withStoreErrors } from './errors/actionErrors';
export { clampPageLimit, decodeCursor, encodeCursor, paginateCursor } from './pagination/cursor';
export type {
  ICursorFetchArgs,
  ICursorPage,
  IPageLimitBounds,
  IPaginateCursorOptions,
} from './pagination/cursor';
export { DocumentCollection } from './store/documentCollection';
export type {
  IDocumentCollectionOptions,
  IDocumentListOptions,
} from './store/documentCollection';
export type {
  IDocumentCodec,
  IDocumentColumns,
  IDocumentErrorSpec,
  IDocumentExtraColumn,
  IDocumentRecord,
} from './store/schema';
