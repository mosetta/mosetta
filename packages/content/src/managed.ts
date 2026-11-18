import type { IContentMutationTarget, TContentMutationResult } from './mutations';
import type { IListedObject } from '@mosetta/stores';
import type { IContentTransport } from './transport';
import { ContentTransportError } from './transport';
import { ContentCommandError } from './commandError';

export const RESOURCE_TARGET_HEADER = 'x-mosetta-resource-target';
export interface IManagedContentRead { readonly document: unknown; readonly target: IContentMutationTarget }
export interface IManagedContentObject extends IListedObject { readonly target: IContentMutationTarget }
export interface IManagedContentTransport extends IContentTransport {
  readManaged(path: string): Promise<IManagedContentRead | null>;
  listManaged(prefix: string): Promise<readonly IManagedContentObject[]>;
}
export function requireResourceTarget(value: unknown): IContentMutationTarget {
  const target = value as IContentMutationTarget | null;
  if (!target || Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))
    || ![target.resourceId, target.incarnation].every((one) => typeof one === 'string' && one.length > 0 && one.length <= 512 && ![...one].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))
    || !Number.isSafeInteger(target.accessVersion) || target.accessVersion < 1) throw new ContentTransportError(503, 'Managed resource target is unavailable');
  return { resourceId: target.resourceId, incarnation: target.incarnation, accessVersion: target.accessVersion };
}
export function managedTransport(transport: IContentTransport): IManagedContentTransport {
  const value = transport as IManagedContentTransport;
  if (typeof value.readManaged !== 'function' || typeof value.listManaged !== 'function') throw new ContentTransportError(503, 'Managed content transport is unavailable');
  return value;
}
export function mutationValue<T extends object>(result: TContentMutationResult<T>): T {
  if (!result.ok) throw new ContentCommandError(result.code, result.code === 'PUBLISH_VALIDATION' ? result.issues : undefined);
  return result;
}
