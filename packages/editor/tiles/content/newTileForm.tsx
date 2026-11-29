// Form and created-confirmation views rendered inside the New Tile modal dialog.
import type { ReactElement, RefObject } from 'react';
import { NewTileModel, TILE_PRESETS } from './newTileModel';
import type { ICreatedTile, INewTileDraft, TTilePreset } from './newTileModel';

export function NewTileCreatedView({ titleId, created, copied, onCopyPath, onCreateAnother, onClose }: {
  readonly titleId: string;
  readonly created: ICreatedTile;
  readonly copied: boolean;
  readonly onCopyPath: () => void;
  readonly onCreateAnother: () => void;
  readonly onClose: () => void;
}): ReactElement {
  return (
    <>
      <div className="new-tile-modal__header">
        <h2 id={titleId}
            className="new-tile-modal__title">{`Created ${created.name}`}</h2>
      </div>
      <p className="new-tile-modal__text">
        Your new tile files are ready in this workspace. The dev server will pick them up automatically.
      </p>
      <div className="new-tile-modal__files"
           data-test-id="new-tile-created-files">
        <div className="new-tile-modal__section-label">Created files</div>
        <ul className="new-tile-modal__file-list">
          {created.files.map((file) => (
            <li key={file}
                className="new-tile-modal__file-item">{file}</li>
          ))}
        </ul>
      </div>
      <div className="new-tile-modal__success-actions">
        <button type="button"
                className="wb-button"
                data-test-id="new-tile-copy-path"
                onClick={onCopyPath}>
          {copied ? 'Copied path' : 'Copy path'}
        </button>
        {created.primaryAbsolute ? (
          <a className="wb-button wb-button--main"
             data-test-id="new-tile-open-vscode"
             href={NewTileModel.vscodeFileHref(created.primaryAbsolute)}>
            Open in VS Code
          </a>
        ) : null}
      </div>
      <div className="new-tile-modal__footer">
        <button type="button"
                className="wb-button"
                data-test-id="new-tile-create-another"
                onClick={onCreateAnother}>
          Create another
        </button>
        <button type="button"
                className="wb-button"
                data-test-id="new-tile-done"
                onClick={onClose}>
          Done
        </button>
      </div>
    </>
  );
}

function TileScaffoldCheckboxes({ draft, submitting, onPatch }: {
  readonly draft: INewTileDraft;
  readonly submitting: boolean;
  readonly onPatch: (patch: Partial<INewTileDraft>) => void;
}): ReactElement {
  return (
    <div className="new-tile-modal__field">
      <span className="new-tile-modal__label">Files to scaffold</span>
      <div className="new-tile-modal__checks">
        <label className="new-tile-modal__check">
          <input type="checkbox"
                 data-test-id="new-tile-opt-ui"
                 checked={draft.ui}
                 disabled={submitting}
                 onChange={(e) => onPatch({ ui: e.target.checked })} />
          <span>React UI</span>
        </label>
        <label className="new-tile-modal__check">
          <input type="checkbox"
                 data-test-id="new-tile-opt-settings"
                 checked={draft.settings}
                 disabled={submitting}
                 onChange={(e) => onPatch({ settings: e.target.checked })} />
          <span>Typed Settings</span>
        </label>
        <label className="new-tile-modal__check">
          <input type="checkbox"
                 data-test-id="new-tile-opt-server"
                 checked={draft.server}
                 disabled={submitting}
                 onChange={(e) => onPatch({ server: e.target.checked })} />
          <span>Server Action + SQLite</span>
        </label>
        <label className={`new-tile-modal__check${!draft.ui ? ' new-tile-modal__check--disabled' : ''}`}>
          <input type="checkbox"
                 data-test-id="new-tile-opt-styles"
                 checked={draft.ui && draft.styles}
                 disabled={submitting || !draft.ui}
                 onChange={(e) => onPatch({ styles: e.target.checked })} />
          <span>CSS</span>
        </label>
      </div>
    </div>
  );
}

export interface INewTileFormProps {
  readonly titleId: string;
  readonly nameInputId: string;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly draft: INewTileDraft;
  readonly submitting: boolean;
  readonly showValidation: boolean;
  readonly validationError: string | null;
  readonly activePreset: TTilePreset | null;
  readonly plannedFiles: readonly string[];
  readonly serverError: string | null;
  readonly onPatch: (patch: Partial<INewTileDraft>) => void;
  readonly onPreset: (preset: TTilePreset) => void;
  readonly onTouch: () => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
}

function TilePresetsGroup({ activePreset, submitting, onPreset }: {
  readonly activePreset: TTilePreset | null;
  readonly submitting: boolean;
  readonly onPreset: (preset: TTilePreset) => void;
}): ReactElement {
  return (
    <div className="new-tile-modal__field">
      <span className="new-tile-modal__label">Quick preset</span>
      <div className="new-tile-modal__presets"
           role="group"
           aria-label="Tile presets">
        {TILE_PRESETS.map((preset) => (
          <button key={preset.id}
                  type="button"
                  className={`new-tile-modal__preset${activePreset === preset.id ? ' new-tile-modal__preset--active' : ''}`}
                  data-test-id={`new-tile-preset-${preset.id}`}
                  aria-pressed={activePreset === preset.id}
                  disabled={submitting}
                  onClick={() => onPreset(preset.id)}>
            {preset.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function NewTileFormView(props: INewTileFormProps): ReactElement {
  const {
    titleId, nameInputId, inputRef, draft, submitting, showValidation,
    validationError, activePreset, plannedFiles, serverError, onPatch, onPreset, onTouch, onSubmit, onClose,
  } = props;
  return (
    <form className="new-tile-modal__form"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}>
      <div className="new-tile-modal__header">
        <h2 id={titleId}
            className="new-tile-modal__title">New tile</h2>
      </div>
      <div className="new-tile-modal__field">
        <label className="new-tile-modal__label"
               htmlFor={nameInputId}>Tile name</label>
        <input ref={inputRef}
               id={nameInputId}
               className="new-tile-modal__input"
               data-test-id="new-tile-name"
               placeholder="e.g. pricingCard"
               spellCheck={false}
               autoComplete="off"
               disabled={submitting}
               value={draft.name}
               onChange={(e) => onPatch({ name: e.target.value })}
               onBlur={onTouch} />
        {showValidation ? (
          <div className="new-tile-modal__validation"
               data-test-id="new-tile-validation"
               role="alert">{validationError}</div>
        ) : null}
      </div>
      <TilePresetsGroup activePreset={activePreset}
                        submitting={submitting}
                        onPreset={onPreset} />
      <TileScaffoldCheckboxes draft={draft}
                              submitting={submitting}
                              onPatch={onPatch} />
      <div className="new-tile-modal__files"
           data-test-id="new-tile-planned-files">
        <div className="new-tile-modal__section-label">Planned files</div>
        {plannedFiles.length > 0 ? (
          <ul className="new-tile-modal__file-list">
            {plannedFiles.map((file) => (
              <li key={file}
                  className="new-tile-modal__file-item">{file}</li>
            ))}
          </ul>
        ) : (
          <div className="new-tile-modal__empty">Enter a valid tile name to preview files.</div>
        )}
      </div>
      {serverError ? (
        <div className="new-tile-modal__error"
             data-test-id="new-tile-error"
             role="alert">{serverError}</div>
      ) : null}
      <div className="new-tile-modal__footer">
        <button type="button"
                className="wb-button"
                data-test-id="new-tile-cancel"
                disabled={submitting}
                onClick={onClose}>
          Cancel
        </button>
        <button type="submit"
                className="wb-button wb-button--main"
                data-test-id="new-tile-submit"
                disabled={submitting || validationError !== null}>
          {submitting ? 'Creating…' : 'Create tile'}
        </button>
      </div>
    </form>
  );
}
