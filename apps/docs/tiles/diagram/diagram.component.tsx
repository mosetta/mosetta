/**
 * @doc Architecture diagram tile
 *
 * Displays an architectural infographic or visual schema generated straight from a `@doc` comment
 * or guide (`![alt](path)` or `@diagram`) with an interactive click-to-zoom Lightbox.
 */

import { useEffect, useState } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/inline.css';
import './diagram.styles.css';
import { DIAGRAM_DEFAULTS } from './diagramCommon';
import type { IDiagramSettings } from './diagramCommon';

export default defineComponentSide<IDiagramSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IDiagramSettings>();
    const [zoomed, setZoomed] = useState(false);

    useEffect(() => {
      if (!zoomed) return undefined;
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') setZoomed(false);
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [zoomed]);

    const src = typeof s.src === 'string' ? s.src.trim() : '';
    const alt = s.alt || s.title || DIAGRAM_DEFAULTS.alt;
    const title = s.title || alt;
    const badge = s.badge || DIAGRAM_DEFAULTS.badge;

    return (
      <>
        <figure {...styler.part('root')}
                className="dui-root docs-diagram">
          <div className="docs-diagram__bar">
            <div className="docs-diagram__left">
              <span className="docs-diagram__badge">{badge}</span>
              <span className="docs-diagram__title"><Inline text={title} /></span>
            </div>
            {src ? (
              <button type="button"
                      className="docs-diagram__zoom-btn"
                      onClick={() => setZoomed(true)}>
                Zoom ⤢
              </button>
            ) : null}
          </div>
          {src ? (
            <button type="button"
                    className="docs-diagram__frame"
                    aria-label={`Zoom diagram: ${alt}`}
                    onClick={() => setZoomed(true)}>
              <img className="docs-diagram__img"
                   src={src}
                   alt={alt}
                   loading="lazy" />
            </button>
          ) : null}
          {s.caption ? <figcaption className="docs-diagram__caption"><Inline text={s.caption} /></figcaption> : null}
        </figure>

        {zoomed && src ? (
          <div className="docs-diagram__lightbox"
               role="dialog"
               aria-modal="true"
               aria-label={alt}
               onClick={() => setZoomed(false)}>
            <img className="docs-diagram__lightbox-img"
                 src={src}
                 alt={alt}
                 onClick={(event) => event.stopPropagation()} />
            <button type="button"
                    className="docs-diagram__lightbox-close"
                    onClick={() => setZoomed(false)}>
              Close (Esc)
            </button>
          </div>
        ) : null}
      </>
    );
  },
  bindable: { title: 'text', caption: 'text', alt: 'text' },
  defaultSettings() {
    return DIAGRAM_DEFAULTS;
  },
});
