import type { IManagedStoreReadPort } from './storeBoundary';

/** Saved primary identity. The opaque Root proof, never this tuple alone, grants a preview. */
export interface IPreviewSavedTarget {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
}
export interface IPreviewResourceGrant {
  readonly target: IPreviewSavedTarget;
  readonly proof: string;
}
/** Fresh server-only native read capability; the hash is cache isolation data, not authority. */
export interface IPreviewReadView {
  readonly reader: IManagedStoreReadPort;
  readonly isolationKey: string;
}
export function isPreviewSavedTarget(value: unknown): value is IPreviewSavedTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as IPreviewSavedTarget;
  return Object.keys(v).length === 3 && ['resourceId', 'incarnation'].every((key) => typeof v[key as 'resourceId'] === 'string' && v[key as 'resourceId'].length > 0 && v[key as 'resourceId'].length <= 512)
    && Number.isSafeInteger(v.accessVersion) && v.accessVersion >= 1;
}
export function isPreviewResourceGrant(value: unknown): value is IPreviewResourceGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as IPreviewResourceGrant;
  return Object.keys(v).length === 2 && isPreviewSavedTarget(v.target) && typeof v.proof === 'string' && v.proof.length > 0 && v.proof.length <= 4096;
}
