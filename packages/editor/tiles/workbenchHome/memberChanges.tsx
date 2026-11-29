import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { AppError, Errors } from '@mosetta/core';
import type { ISitePeople, TPeopleChange } from './peopleModel';
import type { IRoleUseShown, MembersRequestError } from './membersRepository';

export interface IMemberChangeState {
  readonly busy: boolean;
  readonly problem: string | null;
  readonly stale: boolean;
  readonly uses: readonly IRoleUseShown[];
  readonly send: (revision: number, command: TPeopleChange) => Promise<ISitePeople | null>;
  readonly reset: () => void;
  readonly fail: (error: unknown) => void;
}

/** No automatic replay: a conflict must be reviewed before another access mutation. */
export function useMemberChange(change: (revision: number, command: TPeopleChange) => Promise<ISitePeople | null>): IMemberChangeState {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [uses, setUses] = useState<readonly IRoleUseShown[]>([]);
  const reset = (): void => {
    setProblem(null); setStale(false); setUses([]);
  };
  const send = async (revision: number, command: TPeopleChange): Promise<ISitePeople | null> => {
    if (pending.current || stale) return null;
    pending.current = true;
    setBusy(true);
    setProblem(null);
    setUses([]);
    try {
      return await change(revision, command);
    } catch (error) {
      setProblem(Errors.toError(error).message);
      if (AppError.isAppError<MembersRequestError>(error, 'MEMBERS_REQUEST')) {
        setStale(error.status === 409);
        setUses(error.uses);
      }
      return null;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return {
    busy,
    problem,
    stale,
    uses,
    send,
    reset,
    fail: (error: unknown): void => setProblem(Errors.toError(error).message),
  };
}

export function MemberChangeProblem({ mutation, list, reload }: {
  mutation: IMemberChangeState; list: ISitePeople; reload: () => Promise<void>;
}): ReactElement {
  return <>
    {mutation.problem ? <p className="wb-problem"
                           role="alert">{mutation.problem}</p> : null}
    {mutation.uses.length ? <div className="wb-panel wb-access__references">
      <h2 className="wb-panel__title">Used by</h2><ul className="wb-access__summary">
        {mutation.uses.map((use) => <li key={`${use.kind}:${use.id}`}>{use.kind === 'member'
          ? list.people.find((person) => person.id === use.id)?.login ?? 'A project participant'
          : use.kind === 'role' ? `Role: ${list.roles.find((role) => role.id === use.id)?.title ?? 'Unavailable role'}` : 'An active invitation'}</li>)}
      </ul>
    </div> : null}
    {mutation.stale ? <button className="wb-button"
                              type="button"
                              disabled={mutation.busy}
                              onClick={() => void reload().then(mutation.reset).catch(mutation.fail)}>Reload current access</button> : null}
  </>;
}
