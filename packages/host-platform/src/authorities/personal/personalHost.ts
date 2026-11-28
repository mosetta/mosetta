import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IIdentityPersonAccess } from '@mosetta/identity';
import { SqlPersonalMemory } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { identityFailureResponse } from '../../internal/internalAuth';
import { PersonalMemoryExecutor } from '../../bridges/personalMemory';
import type { IPersonalConversationState, PersonalMemoryReleases } from '../../bridges/personalMemory';
import type { IRootPersonalInvocationProps } from '../../bridges/personalAuthorityPort';
import type { IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { readBoundedResponseBody } from '../resourceReadAuthority';

export interface IPersonalHostRuntime {
  /** Fresh primary transport and policy for this native fetch; never app DATABASE. */
  readonly database: () => ISqlDatabase;
  readonly policies: () => IRootSourcePolicyPort;
}

const ENDPOINT = 'https://personal-memory.invalid/v1/personal-memory';
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

function validatePersonalCommand(command: string, input: Record<string, unknown>): void {
  if (!['list', 'read', 'keep', 'remove', 'take'].includes(command)) throw new IdentityError('INVALID_REQUEST');
  const expectedKeys = command === 'keep' ? ['id', 'title', 'state'] : command === 'read' || command === 'remove' ? ['id'] : [];
  if (!hasOnlyKeys(input, expectedKeys)) throw new IdentityError('INVALID_REQUEST');
  if ((command === 'read' || command === 'remove') && typeof input.id !== 'string') throw new IdentityError('INVALID_REQUEST');
}

async function parsePersonalPayload(request: Request): Promise<{ readonly command: string; readonly input: Record<string, unknown>; readonly operationId: string }> {
  if (request.url !== ENDPOINT || request.method !== 'POST') throw new IdentityError('INVALID_REQUEST');
  const { bytes } = await readBoundedResponseBody(request as unknown as Response);
  let result: unknown;
  try {
    result = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array(0)));
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!isRecord(result) || !hasOnlyKeys(result, ['command', 'input', 'operationId']) || !isRecord(result.input) || typeof result.command !== 'string'
    || typeof result.operationId !== 'string' || !/^[A-Za-z0-9-]{16,128}$/.test(result.operationId)) throw new IdentityError('INVALID_REQUEST');
  validatePersonalCommand(result.command, result.input);
  return { command: result.command, input: result.input, operationId: result.operationId };
}

function dispatchPersonalCommand(executor: PersonalMemoryExecutor, command: string, input: Record<string, unknown>): Promise<unknown> {
  if (command === 'list') return executor.listConversations();
  if (command === 'read') return executor.readConversation(String(input.id));
  if (command === 'remove') return executor.removeConversation(String(input.id));
  if (command === 'take') return executor.takeTask();
  if (typeof input.id !== 'string' || typeof input.title !== 'string' || !isRecord(input.state)
    || !Array.isArray(input.state.items) || !Array.isArray(input.state.history)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const state: IPersonalConversationState = { ...input.state, items: input.state.items, history: input.state.history };
  return executor.keepConversation(input.id, input.title, state);
}

/** Pure fetch helper; concrete native WorkerEntrypoints or HTTP servers expose fetch only. */
export async function portablePersonalMemoryFetch(
  ...args: [
    request: Request,
    interactive: (original: Request) => Promise<IIdentityPersonAccess | null>,
    props: IRootPersonalInvocationProps,
    runtime: IPersonalHostRuntime,
  ]
): Promise<Response> {
  const [request, interactive, props, runtime] = args;
  try {
    if (props.sourcePolicy.slot !== 'personal' || props.admission.mode !== 'release') throw new IdentityError('FORBIDDEN');
    const { command, input, operationId } = await parsePersonalPayload(request);
    const original = new Request('https://identity.invalid/', { headers: { authorization: 'Bearer ' + props.credential } });
    let releases: PersonalMemoryReleases = await runtime.policies().check(props.sourcePolicy);
    const canonical = command === 'keep' ? { id: input.id, title: input.title, state: input.state }
      : command === 'read' || command === 'remove' ? { id: input.id } : {};
    const operation = { id: operationId, digest: await ProjectCataloguePolicy.hash(JSON.stringify([command, JSON.stringify(canonical)])) };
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
    const result = await dispatchPersonalCommand(executor, command, input);
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    // safe: errors are normalized into bounded HTTP failure responses via identityFailureResponse
    return identityFailureResponse(error);
  }
}
