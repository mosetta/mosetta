import { IdentityError } from '../errors/identityError';

/** A witness must come from the primary role snapshot; missing revisions never become zero. */
export class ProjectAccessRevisions {
  static require(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return value;
  }
}
