import type { IListTrace } from './internalProps';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { parsePreviewToken, previewDocPath } from '@mosetta/server/previewToken';
import type { IHostContext, IManagedStoreReadPort, IPreviewReadView } from '@mosetta/server/storeCapability';
import { IdentityError } from '@mosetta/identity';
import type { TRequestStoreGrant } from '@mosetta/server/factoryGate';

/** Pure store-capability grant binder (zero cloudflare:workers import, safe in Node and tiles). */
export function hostGrantThrough(ctx: IHostContext | undefined, managedRead?: IManagedStoreReadPort, previewRead?: IPreviewReadView): TRequestStoreGrant | undefined {
  const entrypoint = ctx?.exports?.StoreCapability as ((options: { props: Record<string, unknown> }) => unknown) | undefined;
  if (typeof entrypoint !== 'function') return undefined;
  return Object.assign(
    (...args: Parameters<TRequestStoreGrant>) => {
      const [grant, request, view, assets = []] = args;
      const selected = new URL(request.url).searchParams.get('previewToken') ?? new URLSearchParams(request.headers.get(BLOCK_ORIGIN_HEADER) ?? '').get('preview');
      const target = previewRead && selected ? parsePreviewToken(selected) : null;
      return entrypoint({ props: {
        provider: grant.provider,
        mode: grant.mode,
        ...(grant.published ? { published: true } : {}),
        view,
        assets,
        ...(previewRead ? { previewRead } : {}),
        ...(managedRead ? { managedRead } : {}),
        ...(target ? { previewKey: previewDocPath(target) } : {}),
      } });
    },
    { viewKey: previewRead?.isolationKey ?? null },
  );
}

/** Trusted Root service binding. Neither this binding nor its bearer is projected to an isolate. */
export interface IResourceReadAuthorityBinding {
  bindStore(projectId: string, originalPass: string, listTrace?: IListTrace): Promise<IManagedStoreReadPort>;
}
export interface IStoreReadIdentity {
  forward(target: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

/** Native invocation props retain the original selected credential, independently of inward headers. */
export async function hostStoreReadsThrough(
  ...args: [
    identity: IStoreReadIdentity,
    projectId: string,
    origin: string,
    binding: IResourceReadAuthorityBinding,
    ctx: IHostContext | undefined,
    previewRead?: IPreviewReadView,
    listTrace?: IListTrace,
  ]
): Promise<TRequestStoreGrant> {
  const [identity, projectId, origin, binding, ctx, previewRead, listTrace] = args;
  let port: IManagedStoreReadPort | null = null;
  await identity.forward(new Request(new URL('/__mosetta__/private/resource-read', origin)), async (request) => {
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) throw new IdentityError('INVALID_PASS');
    port = await binding.bindStore(projectId, token, listTrace);
    return new Response(null, { status: 204 });
  });
  const grant = port ? hostGrantThrough(ctx, port, previewRead) : null;
  if (!grant) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return grant;
}
