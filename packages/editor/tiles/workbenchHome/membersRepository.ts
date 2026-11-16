import { AppError, Errors } from '@mosetta/core';
import { SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';
import { sitePeopleOf } from './peopleModel';
import type { ISitePeople, TPeopleChange } from './peopleModel';

export interface IRoleUseShown {
  readonly kind: 'member' | 'role' | 'invitation';
  readonly id: string;
}

/** A rejected access change, including the role references that block deletion. */
export class MembersRequestError extends AppError {
  constructor(message: string, readonly status: number, readonly uses: readonly IRoleUseShown[] = [], parentError?: Error) {
    super({ appErrorType: 'MEMBERS_REQUEST', message, parentError });
  }
}

/** All people and role views use the host's revisioned whole-role contract. */
export class MembersRepository {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  private async request(path: string, init: RequestInit): Promise<ISitePeople> {
    let response: Response;
    try {
      response = await this.fetchImpl(path, { ...init, credentials: 'same-origin', signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new MembersRequestError('People and roles could not be reached. Try again.', 0, [], Errors.toError(error));
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      throw new MembersRequestError('The site returned an invalid access response.', response.status, [], Errors.toError(error));
    }
    if (!response.ok) {
      const problem = value && typeof value === 'object' && 'error' in value ? value.error : null;
      const message = problem && typeof problem === 'object' && 'message' in problem && typeof problem.message === 'string'
        ? problem.message : `The site answered ${response.status}.`;
      const uses: IRoleUseShown[] = [];
      if (problem && typeof problem === 'object' && 'uses' in problem && Array.isArray(problem.uses)) {
        for (const use of problem.uses as unknown[]) {
          if (!use || typeof use !== 'object' || !('kind' in use)) continue;
          const id = 'userId' in use ? use.userId : 'roleId' in use ? use.roleId : 'invitationId' in use ? use.invitationId : null;
          if (typeof id === 'string' && ['member', 'role', 'invitation'].includes(String(use.kind))) uses.push({ kind: use.kind as IRoleUseShown['kind'], id });
        }
      }
      throw new MembersRequestError(message, response.status, uses);
    }
    const list = sitePeopleOf(value);
    if (!list) throw new MembersRequestError('The site returned an invalid access list.', response.status);
    return list;
  }

  list(path: string): Promise<ISitePeople> {
    return this.request(path, { headers: { accept: 'application/json' } });
  }

  change(path: string, revision: number, change: TPeopleChange): Promise<ISitePeople> {
    return this.request(path, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ revision, change }) });
  }
}

export const MEMBERS_REPOSITORY_TOKEN = new SingleDiToken<MembersRepository>('MEMBERS_REPOSITORY_TOKEN');
export function ensureMembersRepository(di: DiContainer): MembersRepository {
  if (!di.hasByToken(MEMBERS_REPOSITORY_TOKEN)) di.registerValueOfToken(MEMBERS_REPOSITORY_TOKEN, new MembersRepository());
  return di.getByToken(MEMBERS_REPOSITORY_TOKEN);
}
