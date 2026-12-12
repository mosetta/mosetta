// "Publish this?" — asked in a modal that names the publication: the revision goes by a name
// in the versions list from then on (the draft's own words are offered, the author may say what
// this publication was about instead). Portalled to the document body inside the hosting
// module's scope class — the pages list and the canvas both ask, each with its own stylesheet.
import { useEffect, useRef, useState } from 'react';
import type { ReactPortal } from 'react';
import { createPortal } from 'react-dom';
import { useComponent } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import { MAX_REVISION_TITLE } from '@mosetta/content';
import './publishModal.css';

export function PublishModal({ host, noun, route, suggested, live, publishing, error, onCancel, onConfirm }: {
  /** the document the dialog goes into — the host module's own */
  host: Document;
  noun: string;
  /** what is being published: the route, or a prefab's name */
  route: string;
  /** the name offered — the draft's words */
  suggested: string;
  /** the live revision this one replaces, or null for the first */
  live: number | null;
  publishing: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (title: string) => void;
}): ReactPortal {
  const self = useComponent().reference;
  const [title, setTitle] = useState(suggested);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  return createPortal(
    <div className={tileScopeClass(self)}
         style={{ display: 'contents' }}>
      <div className="publish-modal__overlay"
           data-test-id="publish-modal"
           onClick={() => {
             if (!publishing) onCancel();
           }}
           onKeyDown={(e) => {
             if (e.key === 'Escape' && !publishing) onCancel();
           }}>
        <div className="publish-modal"
             role="dialog"
             aria-label={`Publish this ${noun}`}
             onClick={(e) => e.stopPropagation()}>
          <div className="publish-modal__title">Publish {route}</div>
          <div className="publish-modal__text">
            {live !== null
              ? `This draft becomes the live revision, in place of r${live}.`
              : 'This draft becomes the live revision — the first one readers get.'}
          </div>
          <label className="publish-modal__label"
                 htmlFor="publish-modal-title">Name this publication</label>
          <input ref={inputRef}
                 id="publish-modal-title"
                 className="publish-modal__input"
                 data-test-id="publish-modal-title"
                 value={title}
                 maxLength={MAX_REVISION_TITLE}
                 spellCheck={false}
                 disabled={publishing}
                 onChange={(e) => setTitle(e.target.value)}
                 onKeyDown={(e) => {
                   if (e.key === 'Enter' && !publishing) onConfirm(title);
                 }} />
          <div className="publish-modal__hint">The name stays with the revision in the versions list — what this publication was about.</div>
          {error ? <div className="publish-modal__error"
                        data-test-id="publish-modal-error">{error}</div> : null}
          <div className="publish-modal__buttons">
            <button type="button"
                    className="publish-modal__button"
                    data-test-id="publish-modal-cancel"
                    disabled={publishing}
                    onClick={onCancel}>
              Cancel
            </button>
            <button type="button"
                    className="publish-modal__button publish-modal__button--primary"
                    data-test-id="publish-modal-confirm"
                    disabled={publishing}
                    onClick={() => onConfirm(title)}>
              {publishing ? 'Publishing…' : 'Publish'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    host.body,
  );
}
