import { IWithError, IWithModuleReference } from '@distrojs/core';

// The unified module envelope every loader resolves to ({module} or {error} — never a reject);
// the holder, useModule and the safe loaders all speak this shape. Framework-agnostic.
export interface IModule<T = unknown> extends IWithModuleReference, IWithError {
  readonly module: T;
}
