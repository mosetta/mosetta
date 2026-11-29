// Dev-only "+ New tile" trigger and creation dialog for `/workbench/palettes`.
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement, ReactPortal } from 'react';
import { createPortal } from 'react-dom';
import { Errors } from '@mosetta/core';
import { tileScopeClass, useComponent } from '@mosetta/react';
import { NewTileCreatedView, NewTileFormView } from './newTileForm';
import {
  DEV_INFO_PATH,
  devTileCreatorClient,
  NewTileModel,
  TILE_NAME_RE,
  useDevTileCreator,
} from './newTileModel';
import type { ICreatedTile, IDevTileCreator, INewTileDraft, TTilePreset } from './newTileModel';

export { DEV_INFO_PATH, TILE_NAME_RE, useDevTileCreator };
export type { IDevTileCreator, INewTileDraft, TTilePreset };

/** @deprecated Use NewTileModel.presetDraftOf(...) instead. */
export function presetDraftOf(preset: TTilePreset, currentName: string): INewTileDraft {
  return NewTileModel.presetDraftOf(preset, currentName);
}

/** @deprecated Use NewTileModel.validate(...) instead. */
export function validateNewTileDraft(draft: INewTileDraft): string | null {
  return NewTileModel.validate(draft);
}

/** @deprecated Use NewTileModel.plannedFilesOf(...) instead. */
export function plannedFilesOf(draft: INewTileDraft): string[] {
  return NewTileModel.plannedFilesOf(draft);
}

/** @deprecated Use NewTileModel.vscodeFileHref(...) instead. */
export function vscodeFileHref(absolutePath: string): string {
  return NewTileModel.vscodeFileHref(absolutePath);
}

interface INewTileDialogState {
  readonly inputRef: React.RefObject<HTMLInputElement | null>;
  readonly draft: INewTileDraft;
  readonly submitting: boolean;
  readonly serverError: string | null;
  readonly created: ICreatedTile | null;
  readonly copied: boolean;
  readonly validationError: string | null;
  readonly showValidation: boolean;
  readonly patchDraft: (patch: Partial<INewTileDraft>) => void;
  readonly applyPreset: (preset: TTilePreset) => void;
  readonly touch: () => void;
  readonly submit: () => Promise<void>;
  readonly copyPath: () => Promise<void>;
  readonly resetForAnother: () => void;
}

function useNewTileDialogState(creator: IDevTileCreator, onClose: () => void, onCreated?: () => void): INewTileDialogState {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<INewTileDraft>(() => NewTileModel.presetDraftOf('ui', ''));
  const [touched, setTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [created, setCreated] = useState<ICreatedTile | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!created) inputRef.current?.focus();
  }, [created]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [submitting, onClose]);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const validationError = NewTileModel.validate(draft);
  const showValidation = (touched || draft.name.length > 0) && validationError !== null;

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (validationError || submitting) return;
    setSubmitting(true);
    setServerError(null);
    try {
      const outcome = await devTileCreatorClient.createTile(creator, draft);
      if (!outcome.ok) {
        setServerError(outcome.message);
        setSubmitting(false);
        return;
      }
      setCreated(outcome.created);
      setSubmitting(false);
      onCreated?.();
    } catch (caught) {
      setServerError(Errors.toError(caught).message || 'Could not reach the local dev server.');
      setSubmitting(false);
    }
  };

  const copyPath = async (): Promise<void> => {
    if (!created) return;
    const target = created.primaryAbsolute ?? created.primaryRelative ?? `tiles/${created.name}`;
    try {
      await navigator.clipboard?.writeText(target);
      setCopied(true);
    } catch {
      // safe: clipboard access can be unavailable in restricted contexts
    }
  };

  return {
    inputRef,
    draft,
    submitting,
    serverError,
    created,
    copied,
    validationError,
    showValidation,
    patchDraft: (patch) => {
      setServerError(null);
      setDraft((prev) => ({ ...prev, ...patch }));
    },
    applyPreset: (preset) => {
      setServerError(null);
      setDraft((prev) => NewTileModel.presetDraftOf(preset, prev.name));
    },
    touch: () => setTouched(true),
    submit,
    copyPath,
    resetForAnother: () => {
      setCreated(null);
      setCopied(false);
      setServerError(null);
      setTouched(false);
      setDraft(NewTileModel.presetDraftOf('ui', ''));
    },
  };
}

function NewTileModal({ creator, onClose, onCreated }: {
  readonly creator: IDevTileCreator;
  readonly onClose: () => void;
  readonly onCreated?: () => void;
}): ReactPortal | null {
  const self = useComponent().reference;
  const nameInputId = useId();
  const titleId = useId();
  const dialog = useNewTileDialogState(creator, onClose, onCreated);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className={tileScopeClass(self)}
         style={{ display: 'contents' }}>
      <div className="new-tile-modal__overlay"
           data-test-id="new-tile-modal"
           onClick={() => {
             if (!dialog.submitting) onClose();
           }}>
        <div className="new-tile-modal"
             role="dialog"
             aria-modal="true"
             aria-labelledby={titleId}
             onClick={(e) => e.stopPropagation()}>
          {dialog.created ? (
            <NewTileCreatedView titleId={titleId}
                                created={dialog.created}
                                copied={dialog.copied}
                                onCopyPath={() => void dialog.copyPath()}
                                onCreateAnother={dialog.resetForAnother}
                                onClose={onClose} />
          ) : (
            <NewTileFormView titleId={titleId}
                             nameInputId={nameInputId}
                             inputRef={dialog.inputRef}
                             draft={dialog.draft}
                             submitting={dialog.submitting}
                             showValidation={dialog.showValidation}
                             validationError={dialog.validationError}
                             activePreset={NewTileModel.activePresetOf(dialog.draft)}
                             plannedFiles={NewTileModel.plannedFilesOf(dialog.draft)}
                             serverError={dialog.serverError}
                             onPatch={dialog.patchDraft}
                             onPreset={dialog.applyPreset}
                             onTouch={dialog.touch}
                             onSubmit={() => void dialog.submit()}
                             onClose={onClose} />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function NewTileAction({ onCreated }: { readonly onCreated?: () => void }): ReactElement | null {
  const creator = useDevTileCreator();
  const [open, setOpen] = useState(false);
  if (!creator) return null;
  return (
    <>
      <button type="button"
              className="wb-button wb-button--main"
              data-test-id="new-tile-open"
              onClick={() => setOpen(true)}>
        + New tile
      </button>
      {open ? (
        <NewTileModal creator={creator}
                      onClose={() => setOpen(false)}
                      onCreated={onCreated} />
      ) : null}
    </>
  );
}
