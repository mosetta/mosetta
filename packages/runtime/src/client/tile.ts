import { IWithError, IWithTileReference } from '@mosetta/core/internal';

// The unified module envelope every loader resolves to ({module} or {error} — never a reject);
// the holder, useTile and the safe loaders all speak this shape. Framework-agnostic.
export interface ILoadedTile<T = unknown> extends IWithTileReference, IWithError {
  readonly module: T;
}
