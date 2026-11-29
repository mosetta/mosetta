import { useCallback, useEffect, useRef, useState } from 'react';
import { useDi, useRoute } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { Errors } from '@mosetta/core';
import { windowEvents } from '@mosetta/runtime/dom';
import { useHostDescription } from '../workbench/projectInfo';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { useSelectedScope } from '../workbench/selectedScope';
import { ensureMembersRepository } from './membersRepository';
import type { ISitePeople, TPeopleChange } from './peopleModel';

const MEMBERS_CHANGED = 'mosetta:members-changed';

export interface IMembersState {
  readonly data: ISitePeople | null;
  readonly problem: string | null;
  readonly reload: () => Promise<ISitePeople | null>;
  readonly change: (revision: number, command: TPeopleChange) => Promise<ISitePeople | null>;
}

/** Discovery state only. A form keeps the revision it actually displayed until an explicit reload. */
export function useMembers(): IMembersState {
  const { info, known } = useHostDescription();
  const repository = ensureMembersRepository(useDi(DI_CONTAINER_TOKEN));
  const path = info?.capabilities.members ?? null;
  const [data, setData] = useState<ISitePeople | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const reload = useCallback(async (): Promise<ISitePeople | null> => {
    if (!path) return null;
    const at = ++generation.current;
    try {
      const next = await repository.list(path);
      if (at === generation.current) {
        setData(next);
        setProblem(null);
      }
      return next;
    } catch (error) {
      if (at === generation.current) setProblem(Errors.toError(error).message);
      throw error;
    }
  }, [path, repository]);
  useEffect(() => {
    setData(null);
    setProblem(null);
    const load = () => {
      void reload().catch(() => undefined);
    };
    load();
    const stop = windowEvents.on(MEMBERS_CHANGED, load);
    return () => {
      generation.current += 1;
      stop();
    };
  }, [reload]);
  const change = async (revision: number, command: TPeopleChange): Promise<ISitePeople | null> => {
    if (!path) return null;
    const next = await repository.change(path, revision, command);
    generation.current += 1;
    setData(next);
    setProblem(null);
    windowEvents.emit(MEMBERS_CHANGED, undefined);
    return next;
  };
  return { data, problem: known && !path ? 'This host does not provide people and role management.' : problem, reload, change };
}

export function useMembersAddress(): (section: 'people' | 'roles', id?: string) => string {
  const route = useRoute();
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, route?.path ?? (typeof window === 'undefined' ? '/workbench' : window.location.pathname));
  const selected = useSelectedScope();
  return (section: 'people' | 'roles', id?: string): string => WorkbenchAddress.scopeHref(WorkbenchAddress.pathOfView(base,
    section === 'people' ? { view: 'people', ...(id ? { personId: id } : {}) } : { view: 'roles', ...(id ? { roleId: id } : {}) }).pathname, selected);
}
