/**
 * @ui-surface workbench.scopes — Access scopes list, creation, and rename
 * @ui-case workbench.scopes.create-rename-and-move [browser] — Owner creates and renames a scope and moves pages into it
 */
// Scope picker, scopes list view, and scope detail page entry point.
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { Link, useDi, useRoute } from '@mosetta/react';
import { useRouter } from '@mosetta/react/internal';
import { windowEvents } from '@mosetta/runtime/dom';
import { ConfirmDialog, Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import '@mosetta/ui/dialog.css';
import { useHostDescription } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { NEW_ITEM, WorkbenchAddress } from '../workbench/workbenchAddress';
import '../workbenchHome/workbenchAccess.css';
import { SCOPES_CHANGED, ScopePageView } from './scopesPage';
import type { IScopesHookState } from './scopesPage';
import { ensureScopesRepository } from './scopesRepository';
import type { IScopeShown, IScopesShown } from './scopesRepository';
import { SettingsGearIcon, TrashIcon } from './workbenchIcons';
import { WorkbenchSkeleton } from './workbenchSkeleton';
import './workbenchPage.css';

function deleteDisabledReason(scope: IScopeShown): string | null {
  if (scope.id === 'common') return 'The default Common scope cannot be deleted.';
  if (!scope.manage) return 'You do not have permission to delete this scope.';
  if (scope.resourceCount > 0) {
    return `Cannot delete: ${scope.resourceCount}\u00A0${scope.resourceCount === 1 ? 'resource is' : 'resources are'} still in this scope.`;
  }
  return null;
}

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

function ScopesTable({ scopes, base, selected, onAskDelete }: {
  scopes: readonly IScopeShown[];
  base: string;
  selected: string;
  onAskDelete: (scope: IScopeShown) => void;
}): ReactElement {
  return (
    <div className="wb-table-wrap">
      <table className="wb-data-table"
             data-test-id="scopes-table">
        <thead>
          <tr>
            <th style={{ width: '32%' }}>Scope</th>
            <th>Description</th>
            <th className="wb-data-table__col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {scopes.map((scope) => {
            const blocked = deleteDisabledReason(scope);
            const settingsHref = WorkbenchAddress.scopeHref(scopesHref(base, scope.id), selected);
            return (
              <tr key={scope.id}
                  data-test-id="scope-row"
                  data-scope-id={scope.id}>
                <td>
                  <div className="wb-table__primary">
                    <Link className="wb-table__title"
                          href={settingsHref}>{scope.title}</Link>
                    {scope.id === 'common' ? <span className="wb-pill">Default</span> : null}
                  </div>
                </td>
                <td>
                  <span className="wb-table__ellipsis"
                        title={scope.description || undefined}>{scope.description || '—'}</span>
                </td>
                <td className="wb-data-table__col-actions">
                  <div className="wb-row-actions">
                    <Link className="wb-icon-btn"
                          href={settingsHref}
                          aria-label={`${scope.manage ? 'Settings' : 'Details'} for ${scope.title}`}
                          title={scope.manage ? 'Settings' : 'Details'}
                          data-test-id="scope-settings">
                      <SettingsGearIcon />
                    </Link>
                    <button type="button"
                            className="wb-icon-btn wb-icon-btn--danger"
                            aria-label={`Delete ${scope.title}`}
                            title={blocked ?? `Delete ${scope.title}`}
                            disabled={Boolean(blocked)}
                            data-test-id="scope-delete"
                            onClick={() => onAskDelete(scope)}>
                      <TrashIcon />
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Scope definitions as a compact aligned table; creating and editing opens a dedicated page. */
export function ScopesView(): ReactElement {
  const base = useScopeBase();
  const { path, data, repository, problem, reload } = useScopes();
  const selected = useSelectedScope();
  const [confirmTarget, setConfirmTarget] = useState<IScopeShown | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const confirmDelete = async (): Promise<void> => {
    if (!confirmTarget || !path || !data || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await repository.remove(path, data.revision, { scopeId: confirmTarget.id, scopeRevision: confirmTarget.revision });
      setConfirmTarget(null);
      await reload();
      windowEvents.emit(SCOPES_CHANGED, undefined);
    } catch (caught: unknown) {
      setDeleteError(Errors.toError(caught).message);
    } finally {
      setDeleting(false);
    }
  };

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
        <WorkbenchSkeleton variant="table"
                           label="Loading scopes" />
      ) : null}
      {data?.scopes.length ? (
        <ScopesTable scopes={data.scopes}
                     base={base}
                     selected={selected}
                     onAskDelete={(scope) => {
                       setDeleteError(null);
                       setConfirmTarget(scope);
                     }} />
      ) : data ? <div className="wb-empty"><p>No scopes available.</p></div> : null}
      <ConfirmDialog open={Boolean(confirmTarget)}
                     title={confirmTarget ? `Delete ${confirmTarget.title}?` : 'Delete scope?'}
                     description="This empty scope will be removed permanently. Roles referencing this scope must be updated first."
                     confirmLabel="Delete scope"
                     tone="danger"
                     busy={deleting}
                     error={deleteError}
                     testId="scope-delete-dialog"
                     onConfirm={() => void confirmDelete()}
                     onCancel={() => {
                       if (!deleting) {
                         setConfirmTarget(null);
                         setDeleteError(null);
                       }
                     }} />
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
