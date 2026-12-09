import { AppError, Errors } from '@mosetta/core';
import { SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';
import { SitePeopleModel } from './peopleModel';
import type { ISitePeople, TPeopleChange } from './peopleModel';

export interface IRoleUseShown {
  readonly kind: 'member' | 'role' | 'invitation';
  readonly id: string;
}

export interface IMembersRequestErrorOptions {
  readonly message: string;
  readonly status: number;
  readonly uses?: readonly IRoleUseShown[];
  readonly parentError?: Error;
}

/** A rejected access change, including the role references that block deletion. */
export class MembersRequestError extends AppError {
  readonly status: number;

  readonly uses: readonly IRoleUseShown[];

  constructor(options: IMembersRequestErrorOptions) {
    super({ appErrorType: 'MEMBERS_REQUEST', message: options.message, status: options.status, parentError: options.parentError });
    this.status = options.status;
    this.uses = options.uses ?? [];
  }
}

function parseRoleUses(rawUses: unknown): IRoleUseShown[] {
  if (!Array.isArray(rawUses)) return [];
  const uses: IRoleUseShown[] = [];
  for (const use of rawUses as unknown[]) {
    if (!use || typeof use !== 'object' || !('kind' in use)) continue;
    const id = 'userId' in use ? use.userId : 'roleId' in use ? use.roleId : 'invitationId' in use ? use.invitationId : null;
    if (typeof id === 'string' && (use.kind === 'member' || use.kind === 'role' || use.kind === 'invitation')) {
      uses.push({ kind: use.kind, id });
    }
  }
  return uses;
}

function membersErrorFromBody(value: unknown, status: number): MembersRequestError {
  const problem = value && typeof value === 'object' && 'error' in value ? value.error : null;
  const hasMessage = problem && typeof problem === 'object' && 'message' in problem && typeof problem.message === 'string';
  const message = hasMessage ? (problem as { message: string }).message : `The site answered ${status}.`;
  const uses = problem && typeof problem === 'object' && 'uses' in problem ? parseRoleUses(problem.uses) : [];
  return new MembersRequestError({ message, status, uses });
}

/** All people and role views use the host's revisioned whole-role contract. */
export class MembersRepository {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  private async fetchResponse(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(path, { ...init, credentials: 'same-origin', signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new MembersRequestError({ message: 'People and roles could not be reached. Try again.', status: 0, parentError: Errors.toError(error) });
    }
  }

  private async parseJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      throw new MembersRequestError({ message: 'The site returned an invalid access response.', status: response.status, parentError: Errors.toError(error) });
    }
  }

  private async request(path: string, init: RequestInit): Promise<ISitePeople> {
    const response = await this.fetchResponse(path, init);
    const value = await this.parseJson(response);
    if (!response.ok) throw membersErrorFromBody(value, response.status);
    const list = SitePeopleModel.parse(value);
    if (!list) throw new MembersRequestError({ message: 'The site returned an invalid access list.', status: response.status });
    return list;
  }

  list(path: string): Promise<ISitePeople> {
    return this.request(path, { headers: { accept: 'application/json' } });
  }

  change(path: string, revision: number, change: TPeopleChange): Promise<ISitePeople> {
    return this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ revision, change }),
    });
  }
}

export const MEMBERS_REPOSITORY_TOKEN = new SingleDiToken<MembersRepository>('@mosetta/editor/members-repository');

export function ensureMembersRepository(di: DiContainer): MembersRepository {
  if (!di.hasByToken(MEMBERS_REPOSITORY_TOKEN)) di.registerValueOfToken(MEMBERS_REPOSITORY_TOKEN, new MembersRepository());
  return di.getByToken(MEMBERS_REPOSITORY_TOKEN);
}
