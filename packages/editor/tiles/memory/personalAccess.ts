import { ProjectAccess } from '@mosetta/server-action/access';
import type { ICaller } from '@mosetta/server-action/core';

/** Personal history is interactive identity data, not a shared project document or service grant. */
export function personalMemoryAccess({ caller, request }: { readonly caller: ICaller | null; readonly request: Request }): boolean {
  // A public render deliberately drops `may`. Keeping the display identity must not give its
  // server-side actions access to personal history that could enter a shared page cache.
  return !!caller && caller.kind === 'session' && typeof caller.id === 'string' && !!caller.id && typeof caller.via === 'string'
    && typeof caller.login === 'string' && !!caller.login && Array.isArray(caller.may)
    && caller.service === undefined && ProjectAccess.of(request) !== null;
}
