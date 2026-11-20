import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IIdentityPersonAccess } from '@mosetta/identity';
import { SqlPersonalMemory } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { identityFailureResponse } from '../../internal/internalAuth';
import { PersonalMemoryExecutor } from '../../bridges/personalMemory';
import type { IPersonalConversationState, PersonalMemoryReleases } from '../../bridges/personalMemory';
import type { IRootPersonalInvocationProps } from '../../bridges/personalAuthorityPort';
import type { IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';

export interface IPersonalHostRuntime {
  /** Fresh primary transport and policy for this native fetch; never app DATABASE. */
  readonly database: () => ISqlDatabase;
  readonly policies: () => IRootSourcePolicyPort;
}

const endpoint = 'https://personal-memory.invalid/v1/personal-memory';
const max = 16 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));

async function payload(request: Request): Promise<Record<string, unknown>> {
  if (request.url !== endpoint || request.method !== 'POST') throw new IdentityError('INVALID_REQUEST');
  const reader = request.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.length;
    if (size > max) {
      await reader.cancel(); throw new IdentityError('INVALID_REQUEST');
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at); at += chunk.length;
  }
  let result: unknown;
  try {
    result = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!object(result) || !only(result, ['command', 'input', 'operationId']) || !object(result.input) || typeof result.command !== 'string'
    || typeof result.operationId !== 'string' || !/^[A-Za-z0-9-]{16,128}$/.test(result.operationId)) throw new IdentityError('INVALID_REQUEST');
  return result;
}

/** Pure fetch helper; concrete native WorkerEntrypoints or HTTP servers expose fetch only. */
export async function portablePersonalMemoryFetch(
  request: Request,
  interactive: (original: Request) => Promise<IIdentityPersonAccess | null>,
  props: IRootPersonalInvocationProps,
  runtime: IPersonalHostRuntime,
): Promise<Response> {
  try {
    if (props.sourcePolicy.slot !== 'personal' || props.admission.mode !== 'release') throw new IdentityError('FORBIDDEN');
    const data = await payload(request); const input = data.input;
    if (!object(input)) throw new IdentityError('INVALID_REQUEST');
    const command = data.command;
    if (!['list', 'read', 'keep', 'remove', 'take'].includes(String(command))) throw new IdentityError('INVALID_REQUEST');
    if (!only(input, command === 'keep' ? ['id', 'title', 'state'] : command === 'read' || command === 'remove' ? ['id'] : [])) throw new IdentityError('INVALID_REQUEST');
    if ((command === 'read' || command === 'remove') && typeof input.id !== 'string') throw new IdentityError('INVALID_REQUEST');
    const original = new Request('https://identity.invalid/', { headers: { authorization: 'Bearer ' + props.credential } });
    let releases: PersonalMemoryReleases = await runtime.policies().check(props.sourcePolicy);
    const canonical = command === 'keep' ? { id: input.id, title: input.title, state: input.state } : command === 'read' || command === 'remove' ? { id: input.id } : {};
    const operation = { id: String(data.operationId), digest: await ProjectCataloguePolicy.hash(JSON.stringify([command, JSON.stringify(canonical)])) };
    const executor = new PersonalMemoryExecutor(props, {
      releases: () => releases,
      session: async () => {
        releases = await runtime.policies().check(props.sourcePolicy);
        return interactive(original);
      },
      repository: (subject, io) => new SqlPersonalMemory(runtime.database(), {
        ...subject, sessionId: props.sessionId, expiresAtMs: props.expiresAtMs,
        sourcePolicy: props.sourcePolicy.seal,
      }, io, operation),
    });
    let result: unknown;
    if (command === 'list') result = await executor.listConversations();
    else if (command === 'read') result = await executor.readConversation(String(input.id));
    else if (command === 'remove') result = await executor.removeConversation(String(input.id));
    else if (command === 'take') result = await executor.takeTask();
    else {
      if (typeof input.id !== 'string' || typeof input.title !== 'string' || !object(input.state) || !Array.isArray(input.state.items) || !Array.isArray(input.state.history)) throw new IdentityError('INVALID_REQUEST');
      const state: IPersonalConversationState = { ...input.state, items: input.state.items, history: input.state.history };
      result = await executor.keepConversation(input.id, input.title, state);
    }
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return identityFailureResponse(error);
  }
}
