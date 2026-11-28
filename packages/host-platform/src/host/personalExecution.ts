import { IdentityError } from '@mosetta/identity';
import type { IIdentityPrivatePort, TIdentityInvocationFactory } from '@mosetta/identity';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { IRequestExecution, IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { withIdentity } from './gateKeeper';
import { hostSessionOf } from './hostIdentity';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import type { IRootSourceInvocationProps } from '../bridges/sourceBindings';

export interface IRootPersonalInvocationProps extends IRootSourceInvocationProps {
  readonly sourcePolicy: IRootSourceAdmission;
}
export type TPersonalExecution = (request: Request, target: IExecutionTarget) => Promise<IRequestExecution | Response | null>;
export interface IPersonalInvocationIdentity {
  bindInvocation<T extends IIdentityPrivatePort>(create: TIdentityInvocationFactory<T>): Promise<T | null>;
}
const actions = new Set(['listConversations', 'readConversation', 'keepConversation', 'removeConversation', 'takeTask']);

/** The state limit is four million JSON characters; its UTF-8 envelope remains finite. */
export const PERSONAL_BODY_MAX = 16 * 1024 * 1024;
async function boundedPersonalBody(request: Request): Promise<Request | Response> {
  const tooLarge = () => Response.json({ error: { code: 'TOO_LARGE', message: 'The personal memory request is too large' } }, { status: 413, headers: { 'cache-control': 'no-store' } });
  if (Number(request.headers.get('content-length') ?? 0) > PERSONAL_BODY_MAX) return tooLarge();
  if (!request.body) return request;
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > PERSONAL_BODY_MAX) {
      await reader.cancel(); return tooLarge();
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at); at += chunk.byteLength;
  }
  return new Request(request, { body: bytes });
}


/** Runs after actual routing and before any generic project-role or visitor classification. */
export function personalExecutionOf(
  ...args: [
    identity: IPersonalInvocationIdentity,
    projectId: string,
    policies: IRootSourcePolicyPort,
    ctx: IHostContext | undefined,
    clientIp?: (request: Request) => string | undefined,
  ]
): TPersonalExecution {
  const [identity, projectId, policies, ctx, clientIp] = args;
  return async (request, target)=>{
    if (target.endpoint !== null || !actions.has(new URL(request.url).pathname.split('/').pop() ?? '')) return null;
    const bound = await policies.bind(target, 'personal');
    if (!bound) return null;
    const create = ctx?.exports?.PersonalMemory;
    if (typeof create !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    let inward: Request | null = null;
    const port = await identity.bindInvocation(async (selected)=>{
      if (selected.proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
      if (selected.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
      await policies.check(bound);
      const props: IRootPersonalInvocationProps = { credential: selected.credential, expiresAtMs: selected.proof.expiresAt * 1000,
        projectId, personId: selected.person.id, sessionId: selected.proof.sessionId, tokenId: selected.proof.tokenId,
        admission: bound.admission, sourcePolicy: bound,
        clientAddress: clientIp ? clientIp(request) ?? null : request.headers.get('cf-connecting-ip') };
      // Safe metadata is informational; every personal I/O independently checks the real pass.
      inward = ProjectAccess.withContext(withIdentity(request, hostSessionOf(selected), []), { projectId, scopeIds: [] });
      return (create as (options: { props: IRootPersonalInvocationProps }) => IIdentityPrivatePort)({ props });
    });
    if (!port || !inward) throw new IdentityError('INVALID_PASS');
    const bounded = await boundedPersonalBody(inward);
    if (bounded instanceof Response) return bounded;
    // This invocation gets no general storage, project SQL, secrets or project callback authority.
    return { request: bounded, personal: port, platform: null, callerOutbound: null, secrets: null, database: null,
      store: ()=>null };
  };
}
