import type { IPreviewReadView } from '@mosetta/server/storeCapability';
import { IdentityError } from '@mosetta/identity';
import { grantThrough } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { TRequestStoreGrant } from '@mosetta/server/factoryGate';
import type { IManagedStoreReadPort } from '@mosetta/server/storeCapability';

/** Trusted Root service binding. Neither this binding nor its bearer is projected to an isolate. */
export interface IResourceReadAuthorityBinding {
  bindStore(projectId: string, originalPass: string): Promise<IManagedStoreReadPort>;
}
export interface IStoreReadIdentity {
  forward(target: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

/** Native invocation props retain the original selected credential, independently of inward headers. */
export async function hostStoreReadsThrough(identity: IStoreReadIdentity, projectId: string, origin: string,
  binding: IResourceReadAuthorityBinding, ctx: IHostContext | undefined, previewRead?: IPreviewReadView): Promise<TRequestStoreGrant> {
  let port: IManagedStoreReadPort | null = null;
  await identity.forward(new Request(new URL('/__mosetta__/private/resource-read', origin)), async (request) => {
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) throw new IdentityError('INVALID_PASS');
    port = await binding.bindStore(projectId, token);
    return new Response(null, { status: 204 });
  });
  const grant = port ? grantThrough(ctx, port, previewRead) : null;
  if (!grant) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return grant;
}
