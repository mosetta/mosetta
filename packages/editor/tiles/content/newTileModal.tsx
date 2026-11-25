// Dev-only "+ New tile" trigger and creation dialog for `/workbench/palettes`.
// Shown only when the local dev server advertises `devTools.createTile` at `/__mosetta__/dev/info`;
// in production / cloud hosts where that route is 404 or lacks the capability, nothing renders.
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tileScopeClass, useComponent } from '@mosetta/react';

export const DEV_INFO_PATH = '/__mosetta__/dev/info';
export const TILE_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

export type TTilePreset = 'ui' | 'interactive' | 'fullstack';

export interface INewTileDraft {
  readonly name: string;
  readonly ui: boolean;
  readonly settings: boolean;
  readonly server: boolean;
  readonly styles: boolean;
}

export interface IDevTileCreator {
  readonly endpoint: string;
  readonly projectRoot: string | null;
}

interface ICreatedTile {
  readonly name: string;
  readonly files: readonly string[];
  readonly primaryRelative: string | null;
  readonly primaryAbsolute: string | null;
}

const PRESETS: readonly { readonly id: TTilePreset; readonly label: string }[] = [
  { id: 'ui', label: 'UI block' },
  { id: 'interactive', label: 'UI + Settings' },
  { id: 'fullstack', label: 'Full-stack + SQLite' },
];

export function presetDraftOf(preset: TTilePreset, currentName: string): INewTileDraft {
  switch (preset) {
    case 'ui':
      return { name: currentName, ui: true, settings: false, server: false, styles: true };
    case 'interactive':
      return { name: currentName, ui: true, settings: true, server: false, styles: true };
    case 'fullstack':
      return { name: currentName, ui: true, settings: true, server: true, styles: true };
  }
}

export function validateNewTileDraft(draft: INewTileDraft): string | null {
  const name = draft.name.trim();
  if (!name) return 'Enter a tile name (e.g. pricingCard).';
  if (!TILE_NAME_RE.test(name)) {
    return 'Start with a lowercase letter and use only letters and digits (e.g. pricingCard).';
  }
  if (!draft.ui && !draft.server) {
    return 'Select at least React UI or Server Action + SQLite.';
  }
  return null;
}

export function plannedFilesOf(draft: INewTileDraft): string[] {
  const name = draft.name.trim();
  if (!TILE_NAME_RE.test(name)) return [];
  if (!draft.ui && !draft.server) return [];
  const dir = `tiles/${name}`;
  const files: string[] = [];
  if (draft.ui) files.push(`${dir}/${name}.component.tsx`);
  if (draft.settings) files.push(`${dir}/${name}.settings.ts`);
  if (draft.server) {
    files.push(`${dir}/${name}Common.ts`);
    files.push(`${dir}/${name}.server.ts`);
  }
  if (draft.ui && draft.styles) files.push(`${dir}/${name}.styles.css`);
  return files;
}

export function vscodeFileHref(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/').replace(/^\/+/, '');
  return `vscode://file/${encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
}

function isAbsolutePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath);
}

function joinProjectPath(root: string, relativePath: string): string {
  const cleanRoot = root.replace(/[\\/]+$/, '');
  const cleanRel = relativePath.replace(/^[\\/]+/, '');
  return `${cleanRoot}/${cleanRel}`;
}

function pickPrimaryFile(files: readonly string[]): string | null {
  return files.find((f) => f.endsWith('.component.tsx'))
    ?? files.find((f) => f.endsWith('.server.ts'))
    ?? files[0]
    ?? null;
}

function activePresetOf(draft: INewTileDraft): TTilePreset | null {
  for (const preset of PRESETS) {
    const sample = presetDraftOf(preset.id, draft.name);
    if (
      sample.ui === draft.ui
      && sample.settings === draft.settings
      && sample.server === draft.server
      && sample.styles === draft.styles
    ) {
      return preset.id;
    }
  }
  return null;
}

function readObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : null;
}

function extractErrorMessage(body: unknown, status: number, tileName: string): string {
  const obj = readObject(body);
  const nestedError = readObject(obj?.error);
  const message = readString(nestedError?.message)
    ?? readString(obj?.error)
    ?? readString(obj?.message);
  if (message) return message;
  if (status === 409) return `Tile "${tileName}" already exists.`;
  if (status === 400) return 'Invalid tile configuration.';
  return `Could not create tile (HTTP ${status}).`;
}

// Cached once per page load so switching views does not re-probe `/__mosetta__/dev/info`.
let cachedDevCreator: Promise<IDevTileCreator | null> | null = null;

function discoverDevTileCreator(): Promise<IDevTileCreator | null> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return Promise.resolve(null);
  }
  cachedDevCreator ??= fetch(DEV_INFO_PATH, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
    .then(async (res): Promise<IDevTileCreator | null> => {
      if (!res.ok) return null;
      const body = readObject(await res.json().catch(() => null));
      const devTools = readObject(body?.devTools);
      const endpoint = readString(devTools?.createTile);
      if (!endpoint || !endpoint.startsWith('/') || endpoint.startsWith('//')) return null;
      const projectRoot = readString(devTools?.projectRoot);
      return { endpoint, projectRoot };
    })
    .catch(() => null);
  return cachedDevCreator;
}

export function useDevTileCreator(): IDevTileCreator | null {
  const [creator, setCreator] = useState<IDevTileCreator | null>(null);
  useEffect(() => {
    let alive = true;
    void discoverDevTileCreator().then((found) => {
      if (alive) setCreator(found);
    });
    return () => {
      alive = false;
    };
  }, []);
  return creator;
}

function NewTileModal({ creator, onClose, onCreated }: {
  readonly creator: IDevTileCreator;
  readonly onClose: () => void;
  readonly onCreated?: () => void;
}) {
  const self = useComponent().reference;
  const nameInputId = useId();
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<INewTileDraft>(() => presetDraftOf('ui', ''));
  const [touched, setTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [created, setCreated] = useState<ICreatedTile | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!created) inputRef.current?.focus();
  }, [created]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [submitting, onClose]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const validationError = validateNewTileDraft(draft);
  const showValidation = (touched || draft.name.length > 0) && validationError !== null;
  const plannedFiles = plannedFilesOf(draft);
  const activePreset = activePresetOf(draft);

  const submit = async () => {
    setTouched(true);
    if (validationError || submitting) return;
    const trimmedName = draft.name.trim();
    const effectiveStyles = draft.ui && draft.styles;
    setSubmitting(true);
    setServerError(null);
    try {
      const res = await fetch(creator.endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          name: trimmedName,
          ui: draft.ui,
          settings: draft.settings,
          server: draft.server,
          styles: effectiveStyles,
        }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setServerError(extractErrorMessage(body, res.status, trimmedName));
        setSubmitting(false);
        return;
      }
      const obj = readObject(body);
      const createdFiles = readStringArray(obj?.files) ?? plannedFilesOf({ ...draft, name: trimmedName, styles: effectiveStyles });
      const projectRoot = readString(obj?.projectRoot) ?? creator.projectRoot;
      const primaryFromResponse = readString(obj?.primaryFile);
      const primaryRelative = pickPrimaryFile(createdFiles);
      const primaryAbsolute = primaryFromResponse && isAbsolutePath(primaryFromResponse)
        ? primaryFromResponse
        : primaryRelative && isAbsolutePath(primaryRelative)
          ? primaryRelative
          : primaryRelative && projectRoot
            ? joinProjectPath(projectRoot, primaryRelative)
            : null;
      setCreated({
        name: trimmedName,
        files: createdFiles,
        primaryRelative,
        primaryAbsolute,
      });
      setSubmitting(false);
      onCreated?.();
    } catch (error) {
      setServerError(error instanceof Error ? error.message : 'Could not reach the local dev server.');
      setSubmitting(false);
    }
  };

  const copyPath = async () => {
    if (!created) return;
    const target = created.primaryAbsolute ?? created.primaryRelative ?? `tiles/${created.name}`;
    try {
      await navigator.clipboard?.writeText(target);
      setCopied(true);
    } catch {
      // Clipboard access can be unavailable in restricted contexts.
    }
  };

  const resetForAnother = () => {
    setCreated(null);
    setCopied(false);
    setServerError(null);
    setTouched(false);
    setDraft(presetDraftOf('ui', ''));
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className={tileScopeClass(self)}
         style={{ display: 'contents' }}>
      <div className="new-tile-modal__overlay"
           data-test-id="new-tile-modal"
           onClick={() => {
             if (!submitting) onClose();
           }}>
        <div className="new-tile-modal"
             role="dialog"
             aria-modal="true"
             aria-labelledby={titleId}
             onClick={(e) => e.stopPropagation()}>
          {created ? (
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
                        onClick={() => void copyPath()}>
                  {copied ? 'Copied path' : 'Copy path'}
                </button>
                {created.primaryAbsolute ? (
                  <a className="wb-button wb-button--main"
                     data-test-id="new-tile-open-vscode"
                     href={vscodeFileHref(created.primaryAbsolute)}>
                    Open in VS Code
                  </a>
                ) : null}
              </div>
              <div className="new-tile-modal__footer">
                <button type="button"
                        className="wb-button"
                        data-test-id="new-tile-create-another"
                        onClick={resetForAnother}>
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
          ) : (
            <form className="new-tile-modal__form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit();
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
                       onChange={(e) => {
                         setServerError(null);
                         setDraft((prev) => ({ ...prev, name: e.target.value }));
                       }}
                       onBlur={() => setTouched(true)} />
                {showValidation ? (
                  <div className="new-tile-modal__validation"
                       data-test-id="new-tile-validation"
                       role="alert">{validationError}</div>
                ) : null}
              </div>

              <div className="new-tile-modal__field">
                <span className="new-tile-modal__label">Quick preset</span>
                <div className="new-tile-modal__presets"
                     role="group"
                     aria-label="Tile presets">
                  {PRESETS.map((preset) => (
                    <button key={preset.id}
                            type="button"
                            className={`new-tile-modal__preset${activePreset === preset.id ? ' new-tile-modal__preset--active' : ''}`}
                            data-test-id={`new-tile-preset-${preset.id}`}
                            aria-pressed={activePreset === preset.id}
                            disabled={submitting}
                            onClick={() => {
                              setServerError(null);
                              setDraft((prev) => presetDraftOf(preset.id, prev.name));
                            }}>
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="new-tile-modal__field">
                <span className="new-tile-modal__label">Files to scaffold</span>
                <div className="new-tile-modal__checks">
                  <label className="new-tile-modal__check">
                    <input type="checkbox"
                           data-test-id="new-tile-opt-ui"
                           checked={draft.ui}
                           disabled={submitting}
                           onChange={(e) => {
                             const checked = e.target.checked;
                             setServerError(null);
                             setDraft((prev) => ({ ...prev, ui: checked }));
                           }} />
                    <span>React UI</span>
                  </label>
                  <label className="new-tile-modal__check">
                    <input type="checkbox"
                           data-test-id="new-tile-opt-settings"
                           checked={draft.settings}
                           disabled={submitting}
                           onChange={(e) => {
                             const checked = e.target.checked;
                             setServerError(null);
                             setDraft((prev) => ({ ...prev, settings: checked }));
                           }} />
                    <span>Typed Settings</span>
                  </label>
                  <label className="new-tile-modal__check">
                    <input type="checkbox"
                           data-test-id="new-tile-opt-server"
                           checked={draft.server}
                           disabled={submitting}
                           onChange={(e) => {
                             const checked = e.target.checked;
                             setServerError(null);
                             setDraft((prev) => ({ ...prev, server: checked }));
                           }} />
                    <span>Server Action + SQLite</span>
                  </label>
                  <label className={`new-tile-modal__check${!draft.ui ? ' new-tile-modal__check--disabled' : ''}`}>
                    <input type="checkbox"
                           data-test-id="new-tile-opt-styles"
                           checked={draft.ui && draft.styles}
                           disabled={submitting || !draft.ui}
                           onChange={(e) => {
                             const checked = e.target.checked;
                             setServerError(null);
                             setDraft((prev) => ({ ...prev, styles: checked }));
                           }} />
                    <span>CSS</span>
                  </label>
                </div>
              </div>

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
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function NewTileAction({ onCreated }: { readonly onCreated?: () => void }) {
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
