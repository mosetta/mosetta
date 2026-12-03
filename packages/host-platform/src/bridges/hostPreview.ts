import { IdentityReplies } from '../internal/internalAuth';
import type { TIdentityReply } from '../internal/internalAuth';
import { IdentityError } from '@mosetta/identity';
import type { IPreviewReadView, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { cookieValues, verifyViewGrant } from '../tokens/tokens';

export { PREVIEW_SHARE_PATH } from '../internal/internalAuth';

/** Private native Root service. A claimed tuple cannot substitute for either original pass or Root MAC. */
export interface IPreviewAuthorityBinding {
  issue(projectId: string, originalPass: string, previewToken: string, expiresAtMs: number): Promise<TIdentityReply<IPreviewResourceGrant>>;
  open(projectId: string, previewToken: string, grant: IPreviewResourceGrant): Promise<TIdentityReply<IPreviewReadView>>;
}
export interface IHostPreview {
  issue(previewToken: string, expiresAtMs: number): Promise<IPreviewResourceGrant>;
  open(previewToken: string, grant: IPreviewResourceGrant): Promise<IPreviewReadView>;
  held(): Promise<IPreviewReadView | null>;
}
interface IForwardIdentity { forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response> }

/** Event-only closure. Public requests with no preview selector perform no Root or identity I/O. */
export function hostPreviewOf(
  ...args: [request: Request, projectId: string, identity: IForwardIdentity | null, binding: IPreviewAuthorityBinding | undefined, secret: string | null]
): IHostPreview {
  const [request, projectId, identity, binding, secret] = args;
  const url = new URL(request.url); const selected = ['GET', 'HEAD'].includes(request.method) ? url.searchParams.get('previewToken')
    : new URLSearchParams(request.headers.get(BLOCK_ORIGIN_HEADER) ?? '').get('preview');
  let opened: Promise<IPreviewReadView | null> | null = null;
  const open = (previewToken: string, grant: IPreviewResourceGrant) => {
    if (!binding || !projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return binding.open(projectId, previewToken, grant).then(IdentityReplies.value);
  };
  return {
    issue: async (previewToken, expiresAtMs) => {
      if (!identity || !binding || !projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
      let result: IPreviewResourceGrant | null = null;
      await identity.forward(new Request(new URL('/__mosetta__/private/preview', url)), async (forwarded) => {
        const token = /^Bearer ([^\s]+)$/.exec(forwarded.headers.get('authorization') ?? '')?.[1];
        if (!token) throw new IdentityError('INVALID_PASS');
        result = IdentityReplies.value(await binding.issue(projectId, token, previewToken, expiresAtMs)); return new Response(null, { status: 204 });
      });
      if (!result) throw new IdentityError('IDENTITY_UNAVAILABLE'); return result;
    },
    open,
    held: () => {
      if (!selected || !secret || !parsePreviewToken(selected)) return Promise.resolve(null);
      opened ??= (async () => {
        for (const token of cookieValues(request, 'mosetta-preview.' + selected)) {
          const verified = await verifyViewGrant(token, url.hostname, secret, undefined, projectId);
          if (verified?.viewed.previewToken === selected && verified.viewed.resource) {
            try {
              return await open(selected, verified.viewed.resource);
            } catch (error) {
              if (error instanceof IdentityError && error.code === 'FORBIDDEN') return null; throw error;
            }
          }
        }
        return null;
      })();
      return opened;
    },
  };
}
