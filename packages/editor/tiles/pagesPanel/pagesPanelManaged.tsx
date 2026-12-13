/** @ui-case workbench.pages.managed-unlock-and-copy — Make an editable copy or detach a page or prefab from its palette */
import { useId, useState } from 'react';
import type { ReactElement } from 'react';
import { CONTENT_COMMAND_PATH, ENTITY_NAME_RE } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useComponent, useDi } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import { SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { ConfirmDialog, Modal } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import type { IPageListEntry } from '../content/contentCommon';
import type { IEntityWords, IPanelBusy } from './pagesPanelModel';
import type { IDocOpener } from './pagesPanelOpener';

interface IManagedResult {
  readonly ok?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly draftId?: string;
}

interface ICopyFields {
  readonly name: string;
  readonly pattern?: string;
}

function ManagedCopyModal({ host, noun, source, page, busy, error, onClose, onCopy }: {
  readonly host: Document;
  readonly noun: string;
  readonly source: string;
  readonly page: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onCopy: (fields: ICopyFields) => void;
}): ReactElement {
  const self = useComponent().reference;
  const formId = useId();
  const [name, setName] = useState(`${source}Copy`);
  const [pattern, setPattern] = useState('');
  const valid = ENTITY_NAME_RE.test(name) && name !== source && (!page || /^\/[^\s#]*$/.test(pattern));
  return (
    <Modal open
           portalHost={host}
           scopeClassName={tileScopeClass(self)}
           testId="pages-managed-copy-modal"
           size="sm"
           title={`Create a copy of this ${noun}`}
           description="The copy opens as an editable draft. The original keeps receiving palette updates."
           closeDisabled={busy}
           onClose={onClose}
           footer={(
             <>
               <button type="button"
                       className="nc-dialog__btn"
                       disabled={busy}
                       onClick={onClose}>Cancel</button>
               <button type="submit"
                       className="nc-dialog__btn nc-dialog__btn--primary"
                       form={formId}
                       data-test-id="pages-managed-copy-confirm"
                       disabled={busy || !valid}>{busy ? 'Copying…' : 'Create copy'}</button>
             </>
           )}>
      <form className="pages-panel__move-fields"
            id={formId}
            aria-busy={busy || undefined}
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && valid) onCopy(page ? { name, pattern } : { name });
            }}>
        <label className="pages-panel__move-field">
          <span className="pages-panel__move-label">Name</span>
          <input className="pages-panel__modal-input"
                 data-test-id="pages-managed-copy-name"
                 autoComplete="off"
                 spellCheck={false}
                 value={name}
                 disabled={busy}
                 onChange={(event) => setName(event.target.value)} />
        </label>
        {page ? (
          <label className="pages-panel__move-field">
            <span className="pages-panel__move-label">New route</span>
            <input className="pages-panel__modal-input"
                   data-test-id="pages-managed-copy-pattern"
                   placeholder="/my-page"
                   autoComplete="off"
                   spellCheck={false}
                   value={pattern}
                   disabled={busy}
                   onChange={(event) => setPattern(event.target.value)} />
          </label>
        ) : null}
        {error ? <p className="nc-dialog__error"
                    role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}

function managedFailure(response: Response, body: IManagedResult | null): string {
  if (response.status === 401 || response.status === 403 || body?.code === 'ACCESS_DENIED') {
    return 'You do not have permission to change this item.';
  }
  if (response.status === 409 || body?.code === 'CONFLICT' || body?.code === 'ALREADY_EXISTS') {
    return 'The name or route is already in use, or this item changed. Refresh and try again.';
  }
  return body?.message ?? 'The platform could not complete this change.';
}

async function updateManagedEntity(target: IPageListEntry['target'], copy?: ICopyFields): Promise<{ response: Response; body: IManagedResult | null }> {
  const response = await fetch(CONTENT_COMMAND_PATH, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ action: copy ? 'managedCopy' : 'managedDetach', input: { target, ...copy } }),
  });
  const body = await response.json().catch(() => null) as IManagedResult | null;
  return { response, body };
}

export function ManagedPageControls({ host, words, entity, busyPanel, opener }: {
  readonly host: Document;
  readonly words: IEntityWords;
  readonly entity: IPageListEntry;
  readonly busyPanel: IPanelBusy;
  readonly opener: IDocOpener;
}): ReactElement {
  const self = useComponent().reference;
  const di = useDi(DI_CONTAINER_TOKEN);
  const [asking, setAsking] = useState<'detach' | 'copy' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = (intent: 'detach' | 'copy' | null): void => {
    setError(null);
    setAsking(intent);
  };
  const submit = async (copy?: ICopyFields): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    busyPanel.begin();
    let changed = false;
    try {
      const { response, body } = await updateManagedEntity(entity.target, copy);
      if (!response.ok || !body?.ok) {
        setError(managedFailure(response, body));
        return;
      }
      changed = true;
      setAsking(null);
      if (di.hasByToken(SERVER_DATA_MANAGER)) di.getByToken(SERVER_DATA_MANAGER).invalidate(['pages']);
      if (copy && body.draftId) opener.openDraft(copy.name, body.draftId);
    } catch {
      // fallback: report the transient failure without closing the form
      setError('Could not reach the platform. Try again.');
    } finally {
      setBusy(false);
      busyPanel.end(changed);
    }
  };

  return (
    <div className="pages-panel__row pages-panel__managed-row"
         data-test-id="pages-managed-controls">
      <span className="pages-panel__row-note">{`Managed by ${entity.managed?.palette}`}</span>
      <div className="pages-panel__managed-actions">
        <button type="button"
                className="pages-panel__route-button"
                data-test-id="pages-managed-detach"
                disabled={busy}
                onClick={() => open('detach')}>Unlock</button>
        <button type="button"
                className="pages-panel__route-button"
                data-test-id="pages-managed-copy"
                disabled={busy}
                onClick={() => open('copy')}>Create copy</button>
      </div>
      {asking === 'detach' ? (
        <ConfirmDialog open
                       portalHost={host}
                       scopeClassName={tileScopeClass(self)}
                       testId="pages-managed-detach-modal"
                       confirmTestId="pages-managed-detach-confirm"
                       title={`Unlock this ${words.noun}?`}
                       description={`You can edit it after unlocking. It will stop receiving updates from ${entity.managed?.palette}.`}
                       confirmLabel="Unlock"
                       busyLabel="Unlocking…"
                       busy={busy}
                       error={error}
                       onCancel={() => open(null)}
                       onConfirm={() => void submit()} />
      ) : null}
      {asking === 'copy' ? (
        <ManagedCopyModal host={host}
                          noun={words.noun}
                          source={entity.name}
                          page={words.kind === 'pages'}
                          busy={busy}
                          error={error}
                          onClose={() => open(null)}
                          onCopy={(fields) => void submit(fields)} />
      ) : null}
    </div>
  );
}
