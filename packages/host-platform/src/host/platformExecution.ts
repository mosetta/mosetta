import { IdentityError } from '@mosetta/identity';
import type { IIdentityPrivatePort } from '@mosetta/identity';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { IRequestExecution, IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { withIdentity } from './gateKeeper';
import { hostSessionOf } from './hostIdentity';
import { IdentityReplies } from '../internal/internalAuth';
import { PersonalMemoryReleases } from '../bridges/personalMemory';
import type { IPersonalInvocationIdentity } from './personalExecution';
import type { IRootPlatformAuthorityBinding, IRootPlatformInvocationProps } from '../bridges/platformAuthorityPort';
import type { IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';

/** Apply the private command budget after exact source admission, before visitor handling. */
export async function boundedPlatformBody(request: Request): Promise<Request | Response> {
  const max = 16 * 1024 * 1024;
  const tooLarge = () => Response.json({ error: { code: 'TOO_LARGE' } }, { status: 413, headers: { 'cache-control': 'no-store' } });
  if (Number(request.headers.get('content-length') ?? 0) > max) return tooLarge();
  if (!request.body) return request;
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > max) {
      await reader.cancel(); return tooLarge();
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at); at += chunk.byteLength;
  }
  return new Request(request, { body: bytes });
}

export type TPlatformExecution = (request: Request, target: IExecutionTarget) => Promise<IRequestExecution | Response | null>;

/** A trusted cabinet source uses global identity, independently of cabinet project membership. */
export function platformAttachmentOf(identity: IPersonalInvocationIdentity, actualHostProjectId: string,
  authority: IRootPlatformAuthorityBinding | undefined, ctx: IHostContext | undefined): TPlatformExecution | undefined {
  if (!authority) return undefined;
  const policies: IRootSourcePolicyPort = {
    bind: async (target, slot) => slot === 'platform' ? IdentityReplies.value(await authority.admit(target)) : null,
    check: async (bound) => {
      const checked = IdentityReplies.value(await authority.check(bound));
      const source = checked.admission.source;
      if (checked.slot !== 'platform' || source.store !== 'provider-private' || !source.integrity) throw new IdentityError('FORBIDDEN');
      return new PersonalMemoryReleases([{ moduleId: checked.admission.moduleId, path: source.path,
        ...(source.provider === undefined ? {} : { provider: source.provider }), integrity: source.integrity, sourceUrl: checked.admission.sourceUrl }]);
    },
  };
  return async (request, target) => {
    if (target.endpoint !== null || !new URL(request.url).pathname.startsWith('/api/server-action/')) return null;
    const bound = await policies.bind(target, 'platform');
    if (!bound) return null;
    const create = ctx?.exports?.PlatformControl;
    if (typeof create !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    let inward: Request | null = null;
    const port = await identity.bindInvocation(async (selected) => {
      if (selected.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
      await policies.check(bound);
      const props: IRootPlatformInvocationProps = { credential: selected.credential,
        expiresAtMs: selected.proof.expiresAt * 1000, projectId: actualHostProjectId,
        personId: selected.person.id, sessionId: selected.proof.sessionId, tokenId: selected.proof.tokenId,
        admission: bound.admission, sourcePolicy: bound, clientAddress: request.headers.get('cf-connecting-ip') };
      inward = ProjectAccess.withContext(withIdentity(request, hostSessionOf(selected), []), { projectId: actualHostProjectId, scopeIds: [] });
      const rawPort = (create as (options: { props: IRootPlatformInvocationProps }) => IIdentityPrivatePort)({ props });
      return ctx?.waitUntil
        ? {
          fetch: (inner: Request) => {
            const work = rawPort.fetch(inner);
            // Keep long-running platform mutations (createSite/removeSite) alive even if the client disconnects.
            if (inner.method === 'POST') ctx.waitUntil!(work.then(() => undefined, () => undefined));
            return work;
          },
        }
        : rawPort;
    });
    // A signed-out account widget can show its sign-in button without obtaining any authority.
    if (!port || !inward) {
      if (new URL(request.url).pathname.split('/').pop() !== 'myAccount') throw new IdentityError('INVALID_PASS');
      inward = ProjectAccess.withContext(withIdentity(request, null, []), { projectId: actualHostProjectId, scopeIds: [] });
    }
    const bounded = await boundedPlatformBody(inward);
    if (bounded instanceof Response) return bounded;
    return { request: bounded, platform: port, personal: null, callerOutbound: null, secrets: null,
      database: null, store: () => null };
  };
}

export function platformAuthorityFetch(request: Request, authority: IRootPlatformAuthorityBinding | undefined,
  props: IRootPlatformInvocationProps): Promise<Response> {
  if (!authority) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return authority.invoke(props, request);
}
