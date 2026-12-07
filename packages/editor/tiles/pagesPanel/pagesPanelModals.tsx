// Delete-page and move/rename confirmation modals for PagesPanel.
import { ReactElement, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tileScopeClass, useComponent, useDi } from '@mosetta/react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { ENTITY_NAME_RE } from '@mosetta/content';
import { ensureScopesRepository } from '../content/scopesRepository';
import type { IScopesShown } from '../content/scopesRepository';
import { useHostDescription } from '../workbench/projectInfo';
import { PagesPanelModel } from './pagesPanelModel';
import type { IRouteVm } from './pagesPanelModel';

export function DeletePageModal({ host, noun, route, deleting, error, onCancel, onConfirm }: {
  readonly host: Document;
  readonly noun: string;
  readonly route: IRouteVm;
  readonly deleting: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}): ReactElement {
  const { revisions, drafts } = PagesPanelModel.versionsOf(route.entity);
  const self = useComponent().reference;
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => confirmRef.current?.focus(), []);
  return createPortal(
    <div className={tileScopeClass(self)}
         style={{ display: 'contents' }}>
      <div className="pages-panel__modal-overlay"
           data-test-id="pages-delete-modal"
           onClick={() => {
             if (!deleting) onCancel();
           }}
           onKeyDown={(e) => {
             if (e.key === 'Escape' && !deleting) onCancel();
           }}>
        <div className="pages-panel__modal pages-panel__delete"
             role="alertdialog"
             aria-label={`Delete this ${noun}`}
             onClick={(e) => e.stopPropagation()}>
          <div className="pages-panel__delete-title">Delete this {noun}?</div>
          <div className="pages-panel__delete-text">
            Do you really want to delete this {noun}? It goes with every version below, and this
            cannot be undone.
            {noun === 'prefab' ? ' Pages that show it keep their own blocks and lose its.' : ''}
          </div>
          <div className="pages-panel__delete-page"
               data-test-id="pages-delete-summary">
            <div className="pages-panel__delete-path">{route.pattern}</div>
            {revisions.length > 0 ? (
              <div className="pages-panel__delete-versions">
                {revisions.map(({ rev, status }) => (
                  <span key={rev}
                        className={`pages-panel__tag pages-panel__tag--${status}`}
                        data-rev={rev}>
                    r{rev} · {status}
                  </span>
                ))}
              </div>
            ) : null}
            {drafts.length > 0 ? (
              <div className="pages-panel__delete-versions">
                {drafts.map((draft) => (
                  <span key={draft.id}
                        className="pages-panel__tag pages-panel__tag--draft"
                        data-draft-id={draft.id}>
                    {PagesPanelModel.draftLabel(draft)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          {error ? <div className="pages-panel__error">{error}</div> : null}
          <div className="pages-panel__delete-buttons">
            <button type="button"
                    className="pages-panel__button"
                    data-test-id="pages-delete-cancel"
                    disabled={deleting}
                    onClick={onCancel}>
              Cancel
            </button>
            <button ref={confirmRef}
                    type="button"
                    className="pages-panel__button pages-panel__button--danger"
                    data-test-id="pages-delete-confirm"
                    disabled={deleting}
                    onClick={onConfirm}>
              {deleting ? 'Deleting…' : `Delete ${noun}`}
            </button>
          </div>
        </div>
      </div>
    </div>,
    host.body,
  );
}

function useScopesList(path: string | null): { scopes: IScopesShown | null; problem: string | null } {
  const repository = ensureScopesRepository(useDi(DI_CONTAINER_TOKEN));
  const [scopes, setScopes] = useState<IScopesShown | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (path) {
      void repository.list(path).then((list) => {
        if (alive) setScopes(list);
      }).catch(() => {
        if (alive) setProblem('The scopes could not be loaded.');
      });
    }
    return () => {
      alive = false;
    };
  }, [path, repository]);
  return { scopes, problem };
}

function scopeOptionsOf(scopes: IScopesShown | null): { readonly value: string; readonly label: string }[] {
  return (scopes?.scopes ?? []).map((scope) => ({ value: scope.id, label: scope.title }));
}

export function MoveResourceModal({ host, noun, name, scopeId, moving, error, onCancel, onConfirm }: {
  readonly host: Document;
  readonly noun: string;
  readonly name: string;
  readonly scopeId: string;
  readonly moving: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: (scopeId: string, newName: string) => void;
}): ReactElement {
  const self = useComponent().reference;
  const { info } = useHostDescription();
  const path = info?.capabilities.scopes ?? null;
  const { scopes, problem } = useScopesList(path);
  const [destination, setDestination] = useState(scopeId);
  const [newName, setNewName] = useState(name);
  const valid = Boolean(scopes?.scopes.some((scope) => scope.id === destination))
    && ENTITY_NAME_RE.test(newName)
    && (destination !== scopeId || newName !== name);
  const alertText = problem ?? error ?? (!path ? 'This host does not offer scope definitions.' : null);
  return createPortal(
    <div className={tileScopeClass(self)}
         style={{ display: 'contents' }}>
      <div className="pages-panel__modal-overlay"
           data-test-id="pages-move-modal"
           onClick={() => {
             if (!moving) onCancel();
           }}>
        <div className="pages-panel__modal"
             role="dialog"
             aria-label={`Move or rename this ${noun}`}
             onClick={(event) => event.stopPropagation()}>
          <div className="pages-panel__modal-title">Move or rename this {noun}</div>
          <label>
            Destination scope
            <Select className="pages-panel__modal-input"
                    testId="pages-move-scope"
                    ariaLabel="Destination scope"
                    searchable
                    value={destination}
                    disabled={moving || !scopes}
                    options={scopeOptionsOf(scopes)}
                    onChange={setDestination} />
          </label>
          <label>
            Name
            <input className="pages-panel__modal-input"
                   data-test-id="pages-move-name"
                   value={newName}
                   disabled={moving}
                   onChange={(event) => setNewName(event.target.value)} />
          </label>
          {alertText ? <p role="alert">{alertText}</p> : null}
          <div className="pages-panel__delete-buttons">
            <button type="button"
                    disabled={moving}
                    onClick={onCancel}>Cancel</button>
            <button type="button"
                    data-test-id="pages-move-confirm"
                    disabled={moving || !valid}
                    onClick={() => onConfirm(destination, newName)}>{moving ? 'Moving…' : 'Move'}</button>
          </div>
        </div>
      </div>
    </div>,
    host.body,
  );
}
