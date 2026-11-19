import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useDi, useRoute, useRouter } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { AppError, Errors } from '@mosetta/core';
import { windowEvents } from '@mosetta/runtime/dom';
import { ensureScopesRepository } from './scopesRepository';
import type { IScopesShown, ScopeRequestError } from './scopesRepository';
import { Composer } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import { useHostDescription } from '../workbench/projectInfo';
import { basePathOf, NEW_ITEM, pathOfView } from '../workbench/workbenchAddress';
import { scopeHref, useSelectedScope } from '../workbench/selectedScope';
import './workbenchPage.css';
import '../workbenchHome/workbenchAccess.css';

const SCOPES_CHANGED = 'mosetta:scopes-changed';

function useScopes() {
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
    const load = () => {
      if (path) void repository.list(path).then((next) => {
        if (alive) {
          setData(next);
          setProblem(null);
        }
      }).catch((error: unknown) => {
        if (alive) setProblem(Errors.toError(error).message);
      });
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
  return basePathOf(route?.pattern ?? null, route?.path ?? (typeof window === 'undefined' ? '/workbench' : window.location.pathname));
}

function scopesHref(base: string, id?: string): string {
  return pathOfView(base, id ? { view: 'scopes', scopeId: id } : { view: 'scopes' }).pathname;
}

export function ScopePicker() {
  const { data, problem } = useScopes();
  const selected = useSelectedScope();
  const router = useRouter();
  if (!data) return problem ? <p className="wb-note"
                                 role="status">Scopes unavailable</p> : null;
  return <label className="workbench__scope"
                data-test-id="workbench-scope-picker">
    <span>Scope</span>
    <select className="wb-input"
            value={selected}
            aria-label="Selected resource scope"
            onChange={(event) => {
              const href = scopeHref(`${window.location.pathname}${window.location.search}`, event.target.value);
              void router.navigate(href).then((moved) => {
                if (!moved) window.location.assign(href);
              });
            }}>
      {!data.scopes.some((scope) => scope.id === selected) ? <option value={selected}>Unavailable scope</option> : null}
      {data.scopes.map((scope) => <option key={scope.id}
                                          value={scope.id}>{scope.title}</option>)}
    </select>
  </label>;
}

/** Scope definitions are cards; creating and editing one opens its own page. */
export function ScopesView() {
  const base = useScopeBase();
  const { data, problem, reload } = useScopes();
  const selected = useSelectedScope();
  return <section className="wb-page wb-access"
                  data-test-id="workbench-scopes">
    <header className="wb-page__header">
      <div><h1 className="wb-page__heading">Scopes</h1><p className="wb-page__intro">Group resources and give roles access to each group.</p></div>
      {data?.create ? <Link className="wb-button wb-button--main"
                            href={scopeHref(scopesHref(base, NEW_ITEM), selected)}
                            data-test-id="scope-create">Create scope</Link> : null}
    </header>
    {problem ? <div className="wb-problem wb-actions"
                    role="alert"><span>{problem}</span><button type="button"
                                                               className="wb-button"
                                                               onClick={() => void reload().catch(() => undefined)}>Reload</button></div> : null}
    {!data && !problem ? <p className="wb-note"
                            role="status">Loading scopes…</p> : null}
    {data?.scopes.length ? <ul className="wb-cards">
      {data.scopes.map((scope) => <li className="wb-card"
                                      key={scope.id}
                                      data-test-id="scope-card"
                                      data-scope-id={scope.id}>
        <div className="wb-card__top">
          <Link className="wb-card__title"
                href={scopeHref(scopesHref(base, scope.id), selected)}>{scope.title}</Link>
          {scope.id === 'common' ? <span className="wb-pill">Default</span> : null}
        </div>
        {scope.description ? <p className="wb-card__lead">{scope.description}</p> : null}
        <div className="wb-card__foot">
          <Link className="wb-button"
                href={scopeHref(pathOfView(base, { view: 'list', kind: 'pages' }).pathname, scope.id)}>Open resources</Link>
          <Link className="wb-button"
                href={scopeHref(scopesHref(base, scope.id), selected)}>{scope.manage ? 'Settings' : 'Details'}</Link>
        </div>
      </li>)}
    </ul> : data ? <div className="wb-empty"><p>No scopes available.</p></div> : null}
  </section>;
}

export function ScopePage({ id }: { id: string }) {
  const base = useScopeBase();
  const state = useScopes();
  const selected = useSelectedScope();
  const [baseline, setBaseline] = useState<typeof state.data>(null);
  useEffect(() => {
    if (state.data && !baseline) setBaseline(state.data);
  }, [state.data, baseline]);
  const scope = (baseline ?? state.data)?.scopes.find((one) => one.id === id);
  const creating = id === NEW_ITEM;
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [title, setTitle] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const permitted = creating ? state.data?.create === true : scope?.manage === true;
  const save = async () => {
    if (!state.path || !baseline || pending.current || stale || !permitted || !creating && !scope) return;
    pending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const fields = { title: title ?? scope?.title ?? '', description: description ?? scope?.description ?? '' };
      const result = await state.repository.change(state.path, baseline.revision, creating ? { do: 'create', fields }
        : { do: 'update', scopeId: id, scopeRevision: scope!.revision, fields });
      const next = await state.reload();
      if (next) setBaseline(next);
      windowEvents.emit(SCOPES_CHANGED, undefined);
      const href = scopeHref(scopesHref(base, result.id), selected);
      if (!await router.navigate(href)) window.location.assign(href);
    } catch (error) {
      if (AppError.isAppError<ScopeRequestError>(error, 'SCOPE_REQUEST') && error.status === 409) setStale(true);
      setProblem(Errors.toError(error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <section className={`wb-page wb-page--narrow wb-access${busy ? ' wb-busy' : ''}`}
                  data-test-id="workbench-scope-page"
                  aria-busy={busy}
                  data-frozen={busy || undefined}>
    <Link className="wb-back"
          href={scopeHref(scopesHref(base), selected)}>Scopes</Link>
    <header className="wb-page__header">
      <div><h1 className="wb-page__heading">{creating ? 'Create scope' : scope?.title ?? 'Scope'}</h1>
        <p className="wb-page__intro">Roles control access to the resources in this scope.</p></div>
      {scope?.id === 'common' ? <span className="wb-pill">Default</span> : null}
    </header>
    {state.problem || problem ? <p className="wb-problem"
                                   role="alert">{problem ?? state.problem}</p> : null}
    {stale ? <button type="button"
                     className="wb-button"
                     onClick={() => void state.reload().then((next) => {
                       if (next) setBaseline(next);
                       setStale(false);
                       setProblem(null);
                       setTitle(null);
                       setDescription(null);
                     }).catch((error: unknown) => setProblem(Errors.toError(error).message))}>Reload current settings</button> : null}
    {!state.data && !state.problem ? <p className="wb-note"
                                        role="status">Loading scope…</p> : null}
    {state.data && !creating && !scope ? <div className="wb-empty"><p>This scope is unavailable.</p></div> : null}
    {state.data && (creating || scope) ? <form className="wb-panel"
                                               onSubmit={(event) => {
                                                 event.preventDefault();
                                                 void save();
                                               }}>
      <h2 className="wb-panel__title">Scope details</h2>
      <label className="wb-access__field">Title<input className="wb-input"
                                                      data-test-id="scope-title"
                                                      required
                                                      maxLength={80}
                                                      value={title ?? scope?.title ?? ''}
                                                      disabled={!permitted || stale || busy}
                                                      onChange={(event) => setTitle(event.target.value)} /></label>
      <div className="wb-access__field"
           role="group"
           aria-labelledby="scope-description-label">
        <span id="scope-description-label">Description</span>
        <Composer size="roomy"
                  maxLength={1000}
                  rows={3}
                  value={description ?? scope?.description ?? ''}
                  disabled={!permitted || stale || busy}
                  onChange={setDescription} />
      </div>
      {permitted ? <div className="wb-actions">
        <button type="submit"
                className="wb-button wb-button--main"
                data-test-id="scope-save"
                disabled={busy || stale || !(title ?? scope?.title ?? '').trim()}>{busy ? 'Working…' : creating ? 'Create scope' : 'Save settings'}</button>
      </div> : <p className="wb-access__note">You can view these settings.</p>}
    </form> : null}
  </section>;
}
