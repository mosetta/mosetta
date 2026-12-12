// Detail and creation page for a single resource scope in the workbench.
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { AppError, Errors } from '@mosetta/core';
import { Link } from '@mosetta/react';
import { useRouter } from '@mosetta/react/internal';
import { windowEvents } from '@mosetta/runtime/dom';
import { Composer, ConfirmDialog } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import '@mosetta/ui/dialog.css';
import { useSelectedScope } from '../workbench/selectedScope';
import { NEW_ITEM, WorkbenchAddress } from '../workbench/workbenchAddress';
import '../workbenchHome/workbenchAccess.css';
import type { IScopeShown, IScopesShown, ScopeRequestError, ScopesRepository } from './scopesRepository';
import { WorkbenchSkeleton } from './workbenchSkeleton';
import './workbenchPage.css';

export const SCOPES_CHANGED = 'mosetta:scopes-changed';

export interface IScopesHookState {
  readonly path: string | null;
  readonly data: IScopesShown | null;
  readonly repository: ScopesRepository;
  readonly problem: string | null;
  readonly reload: () => Promise<IScopesShown | null>;
}

function scopeDeleteBlockedReason(scope: IScopeShown | undefined): string | null {
  if (!scope) return null;
  if (scope.id === 'common') return 'The default Common scope cannot be deleted.';
  if (scope.resourceCount > 0) {
    return `Cannot delete: ${scope.resourceCount}\u00A0${scope.resourceCount === 1 ? 'resource is' : 'resources are'} still in this scope.`;
  }
  return null;
}

function ScopeFormFooter({ creating, scope, disabled, busy, stale, canSave, onRequestDelete }: {
  creating: boolean;
  scope: IScopeShown | undefined;
  disabled: boolean;
  busy: boolean;
  stale: boolean;
  canSave: boolean;
  onRequestDelete: () => void;
}): ReactElement {
  const deleteBlocked = scopeDeleteBlockedReason(scope);
  return (
    <div className="wb-form-footer">
      {!creating && scope ? (
        <button type="button"
                className="wb-button wb-button--danger-muted"
                data-test-id="scope-delete-btn"
                title={deleteBlocked ?? `Delete ${scope.title}`}
                disabled={disabled || Boolean(deleteBlocked)}
                onClick={onRequestDelete}>Delete scope</button>
      ) : <span />}
      <div className="wb-form-footer__primary">
        <button type="submit"
                className="wb-button wb-button--main"
                data-test-id="scope-save"
                disabled={busy || stale || !canSave}>
          {busy ? 'Working…' : creating ? 'Create scope' : 'Save settings'}
        </button>
      </div>
    </div>
  );
}

interface IScopeFormProps {
  creating: boolean; scope: IScopeShown | undefined; title: string | null; description: string | null;
  permitted: boolean; stale: boolean; busy: boolean;
  onTitle: (value: string) => void; onDescription: (value: string) => void;
  onSubmit: () => void; onRequestDelete: () => void;
}

function ScopeDetailsForm({ creating, scope, title, description, permitted, stale, busy, onTitle, onDescription, onSubmit, onRequestDelete }: IScopeFormProps): ReactElement {
  const shownTitle = title ?? scope?.title ?? '';
  const shownDescription = description ?? scope?.description ?? '';
  const disabled = !permitted || stale || busy;
  return (
    <form className="wb-panel"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}>
      <h2 className="wb-panel__title">Scope details</h2>
      <label className="wb-access__field">
        Title
        <input className="wb-input"
               data-test-id="scope-title"
               required
               maxLength={80}
               value={shownTitle}
               disabled={disabled}
               onChange={(event) => onTitle(event.target.value)} />
      </label>
      <div className="wb-access__field"
           role="group"
           aria-labelledby="scope-description-label">
        <span id="scope-description-label">Description</span>
        <Composer size="roomy"
                  maxLength={1000}
                  rows={3}
                  value={shownDescription}
                  disabled={disabled}
                  onChange={onDescription} />
      </div>
      {permitted ? (
        <ScopeFormFooter creating={creating}
                         scope={scope}
                         disabled={disabled}
                         busy={busy}
                         stale={stale}
                         canSave={Boolean(shownTitle.trim())}
                         onRequestDelete={onRequestDelete} />
      ) : <p className="wb-access__note">You can view these settings.</p>}
    </form>
  );
}

function buildScopeChange(options: {
  readonly creating: boolean;
  readonly id: string;
  readonly scope: IScopeShown | undefined;
  readonly title: string | null;
  readonly description: string | null;
}): { readonly do: 'create'; readonly fields: { readonly title: string; readonly description: string } }
  | { readonly do: 'update'; readonly scopeId: string; readonly scopeRevision: number; readonly fields: { readonly title: string; readonly description: string } }
  | null {
  const { creating, id, scope, title, description } = options;
  if (!creating && !scope) return null;
  const fields = { title: title ?? scope?.title ?? '', description: description ?? scope?.description ?? '' };
  return creating
    ? { do: 'create', fields }
    : { do: 'update', scopeId: id, scopeRevision: scope!.revision, fields };
}

function ScopePageBody({ state, editor }: { state: IScopesHookState; editor: ReturnType<typeof useScopePageEditor> }): ReactElement {
  if (!state.data && !state.problem) {
    return <WorkbenchSkeleton variant="form"
                              label="Loading scope" />;
  }
  if (state.data && !editor.creating && !editor.scope) {
    return <div className="wb-empty"><p>This scope is unavailable.</p></div>;
  }
  if (!state.data) return <></>;
  return (
    <>
      <ScopeDetailsForm creating={editor.creating}
                        scope={editor.scope}
                        title={editor.title}
                        description={editor.description}
                        permitted={editor.permitted}
                        stale={editor.stale}
                        busy={editor.busy}
                        onTitle={editor.setTitle}
                        onDescription={editor.setDescription}
                        onSubmit={() => void editor.save()}
                        onRequestDelete={() => editor.setConfirmDelete(true)} />
      <ConfirmDialog open={editor.confirmDelete}
                     title={editor.scope ? `Delete ${editor.scope.title}?` : 'Delete scope?'}
                     description="This empty scope will be removed permanently. Roles referencing this scope must be updated first."
                     confirmLabel="Delete scope"
                     tone="danger"
                     busy={editor.busy}
                     error={editor.problem}
                     testId="scope-delete-dialog"
                     onConfirm={() => void editor.remove()}
                     onCancel={() => {
                       if (!editor.busy) editor.setConfirmDelete(false);
                     }} />
    </>
  );
}

interface IScopePageEditor {
  readonly creating: boolean; readonly scope: IScopeShown | undefined; readonly permitted: boolean;
  readonly busy: boolean; readonly stale: boolean; readonly problem: string | null;
  readonly title: string | null; readonly setTitle: (value: string | null) => void;
  readonly description: string | null; readonly setDescription: (value: string | null) => void;
  readonly save: () => Promise<void>; readonly remove: () => Promise<void>;
  readonly confirmDelete: boolean; readonly setConfirmDelete: (value: boolean) => void;
  readonly reloadCurrent: () => void;
}

function useScopePageEditor(options: {
  readonly id: string; readonly base: string; readonly state: IScopesHookState; readonly scopesHref: (base: string, id?: string) => string;
}): IScopePageEditor {
  const { id, base, state, scopesHref } = options;
  const selected = useSelectedScope();
  const router = useRouter();
  const [baseline, setBaseline] = useState<IScopesShown | null>(null);
  useEffect(() => {
    if (state.data && !baseline) setBaseline(state.data);
  }, [state.data, baseline]);
  const scope = (baseline ?? state.data)?.scopes.find((one) => one.id === id);
  const creating = id === NEW_ITEM;
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const pending = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [title, setTitle] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const permitted = creating ? state.data?.create === true : scope?.manage === true;

  const save = async (): Promise<void> => {
    const change = buildScopeChange({ creating, id, scope, title, description });
    if (!state.path || !baseline || pending.current || stale || !permitted || !change) return;
    pending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const result = await state.repository.change(state.path, baseline.revision, change);
      const next = await state.reload();
      if (next) setBaseline(next);
      windowEvents.emit(SCOPES_CHANGED, undefined);
      const href = WorkbenchAddress.scopeHref(scopesHref(base, result.id), selected);
      if (!await router.navigate(href)) window.location.assign(href);
    } catch (error) {
      if (AppError.isAppError<ScopeRequestError>(error, 'SCOPE_REQUEST') && error.status === 409) setStale(true);
      setProblem(Errors.toError(error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!state.path || !baseline || !scope || pending.current || stale || !permitted) return;
    pending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await state.repository.remove(state.path, baseline.revision, { scopeId: scope.id, scopeRevision: scope.revision });
      setConfirmDelete(false);
      await state.reload();
      windowEvents.emit(SCOPES_CHANGED, undefined);
      const href = WorkbenchAddress.scopeHref(scopesHref(base), selected === scope.id ? 'common' : selected);
      if (!await router.navigate(href)) window.location.assign(href);
    } catch (error) {
      if (AppError.isAppError<ScopeRequestError>(error, 'SCOPE_REQUEST') && error.status === 409) setStale(true);
      setProblem(Errors.toError(error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const reloadCurrent = (): void => {
    void state.reload().then((next) => {
      if (next) setBaseline(next);
      setStale(false);
      setProblem(null);
      setTitle(null);
      setDescription(null);
    }).catch((error: unknown) => setProblem(Errors.toError(error).message));
  };

  return { creating, scope, permitted, busy, stale, problem, title, setTitle, description, setDescription, save, remove, confirmDelete, setConfirmDelete, reloadCurrent };
}

export function ScopePageView({ id, base, state, scopesHref }: {
  id: string;
  base: string;
  state: IScopesHookState;
  scopesHref: (base: string, id?: string) => string;
}): ReactElement {
  const selected = useSelectedScope();
  const editor = useScopePageEditor({ id, base, state, scopesHref });
  const shownProblem = editor.problem ?? state.problem;
  return (
    <section className={`wb-page wb-page--narrow wb-access${editor.busy ? ' wb-busy' : ''}`}
             data-test-id="workbench-scope-page"
             aria-busy={editor.busy}
             data-frozen={editor.busy || undefined}>
      <Link className="wb-back"
            href={WorkbenchAddress.scopeHref(scopesHref(base), selected)}>Scopes</Link>
      <header className="wb-page__header">
        <div>
          <h1 className="wb-page__heading">{editor.creating ? 'Create scope' : editor.scope?.title ?? 'Scope'}</h1>
          <p className="wb-page__intro">Roles control access to the resources in this scope.</p>
        </div>
        {editor.scope?.id === 'common' ? <span className="wb-pill">Default</span> : null}
      </header>
      {shownProblem ? <p className="wb-problem"
                         role="alert">{shownProblem}</p> : null}
      {editor.stale ? (
        <button type="button"
                className="wb-button"
                onClick={editor.reloadCurrent}>Reload current settings</button>
      ) : null}
      <ScopePageBody state={state}
                     editor={editor} />
    </section>
  );
}
