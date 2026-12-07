/**
 * @ui-surface workbench.scopes — Access scopes list, creation, and rename
 * @ui-case workbench.scopes.create-rename-and-move [browser] — Owner creates and renames a scope and moves pages into it
 */
// Scope picker, scopes list view, and scope detail page entry point.
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { Link, useDi, useRoute, useRouter } from '@mosetta/react';
import { windowEvents } from '@mosetta/runtime/dom';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { useHostDescription } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { NEW_ITEM, WorkbenchAddress } from '../workbench/workbenchAddress';
import '../workbenchHome/workbenchAccess.css';
import { SCOPES_CHANGED, ScopePageView } from './scopesPage';
import type { IScopesHookState } from './scopesPage';
import { ensureScopesRepository } from './scopesRepository';
import type { IScopesShown } from './scopesRepository';
import './workbenchPage.css';

function useScopes(): IScopesHookState {
  const { info, known } = useHostDescription();
  const repository = ensureScopesRepository(useDi(DI_CONTAINER_TOKEN));
  const path = info?.capabilities.scopes ?? null;
  const [data, setData] = useState<IScopesShown | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!path) return null;
    const next = await repository.list(path);
    setData(next);
    setProblem(null);
    return next;
  }, [path, repository]);
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      if (path) {
        void repository.list(path).then((next) => {
          if (alive) {
            setData(next);
            setProblem(null);
          }
        }).catch((error: unknown) => {
          if (alive) setProblem(Errors.toError(error).message);
        });
      }
    };
    load();
    const stop = windowEvents.on(SCOPES_CHANGED, load);
    return () => {
      alive = false;
      stop();
    };
  }, [path, repository]);
  return { path, data, repository, problem: known && !path ? 'This host does not provide scope management.' : problem, reload };
}

function useScopeBase(): string {
  const route = useRoute();
  return WorkbenchAddress.basePathOf(route?.pattern ?? null, route?.path ?? (typeof window === 'undefined' ? '/workbench' : window.location.pathname));
}

function scopesHref(base: string, id?: string): string {
  return WorkbenchAddress.pathOfView(base, id ? { view: 'scopes', scopeId: id } : { view: 'scopes' }).pathname;
}

export function ScopePicker(): ReactElement | null {
  const { data, problem } = useScopes();
  const selected = useSelectedScope();
  const router = useRouter();
  if (!data) {
    return problem ? (
      <p className="wb-note"
         role="status">Scopes unavailable</p>
    ) : null;
  }
  const options = [
    ...(!data.scopes.some((scope) => scope.id === selected) ? [{ value: selected, label: 'Unavailable scope' }] : []),
    ...data.scopes.map((scope) => ({ value: scope.id, label: scope.title })),
  ];
  return (
    <label className="workbench__scope"
           data-test-id="workbench-scope-picker">
      <span>Scope</span>
      <Select className="wb-input"
              ariaLabel="Selected resource scope"
              searchable
              value={selected}
              options={options}
              onChange={(nextScope) => {
                const href = WorkbenchAddress.scopeHref(`${window.location.pathname}${window.location.search}`, nextScope);
                void router.navigate(href).then((moved) => {
                  if (!moved) window.location.assign(href);
                });
              }} />
    </label>
  );
}

/** Scope definitions are cards; creating and editing one opens its own page. */
export function ScopesView(): ReactElement {
  const base = useScopeBase();
  const { data, problem, reload } = useScopes();
  const selected = useSelectedScope();
  return (
    <section className="wb-page wb-access"
             data-test-id="workbench-scopes">
      <header className="wb-page__header">
        <div>
          <h1 className="wb-page__heading">Scopes</h1>
          <p className="wb-page__intro">Group resources and give roles access to each group.</p>
        </div>
        {data?.create ? (
          <Link className="wb-button wb-button--main"
                href={WorkbenchAddress.scopeHref(scopesHref(base, NEW_ITEM), selected)}
                data-test-id="scope-create">Create scope</Link>
        ) : null}
      </header>
      {problem ? (
        <div className="wb-problem wb-actions"
             role="alert">
          <span>{problem}</span>
          <button type="button"
                  className="wb-button"
                  onClick={() => void reload().catch(() => undefined)}>Reload</button>
        </div>
      ) : null}
      {!data && !problem ? (
        <p className="wb-note"
           role="status">Loading scopes…</p>
      ) : null}
      {data?.scopes.length ? (
        <ul className="wb-cards">
          {data.scopes.map((scope) => (
            <li className="wb-card"
                key={scope.id}
                data-test-id="scope-card"
                data-scope-id={scope.id}>
              <div className="wb-card__top">
                <Link className="wb-card__title"
                      href={WorkbenchAddress.scopeHref(scopesHref(base, scope.id), selected)}>{scope.title}</Link>
                {scope.id === 'common' ? <span className="wb-pill">Default</span> : null}
              </div>
              {scope.description ? <p className="wb-card__lead">{scope.description}</p> : null}
              <div className="wb-card__foot">
                <Link className="wb-button"
                      href={WorkbenchAddress.scopeHref(WorkbenchAddress.pathOfView(base, { view: 'list', kind: 'pages' }).pathname, scope.id)}>Open resources</Link>
                <Link className="wb-button"
                      href={WorkbenchAddress.scopeHref(scopesHref(base, scope.id), selected)}>{scope.manage ? 'Settings' : 'Details'}</Link>
              </div>
            </li>
          ))}
        </ul>
      ) : data ? <div className="wb-empty"><p>No scopes available.</p></div> : null}
    </section>
  );
}

export function ScopePage({ id }: { id: string }): ReactElement {
  const base = useScopeBase();
  const state = useScopes();
  return (
    <ScopePageView id={id}
                   base={base}
                   state={state}
                   scopesHref={scopesHref} />
  );
}
