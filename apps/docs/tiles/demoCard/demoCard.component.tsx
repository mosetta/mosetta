/**
 * @doc Demo card tile
 *
 * Interactive UI showcase tile embedded in Mosetta documentation guides to demonstrate typed Zod
 * settings, scoped styles, and live prop re-rendering without rebuilding the host site.
 */

import { useState } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './demoCard.styles.css';
import { DEMO_CARD_DEFAULTS, normalizeDemoAccent } from './demoCardCommon';
import type { IDemoCardSettings } from './demoCardCommon';

export default defineComponentSide<IDemoCardSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IDemoCardSettings>();
    const [clicks, setClicks] = useState(0);
    const accent = normalizeDemoAccent(s.accent);
    const compactClass = s.compact ? ' docs-demo-card--compact' : '';
    return (
      <article {...styler.part('root')}
               className={`dui-root docs-demo-card docs-demo-card--${accent}${compactClass}`}>
        <div className="docs-demo-card__top">
          <span className="docs-demo-card__eyebrow">{s.eyebrow || DEMO_CARD_DEFAULTS.eyebrow}</span>
          {s.badge ? <span className="docs-demo-card__badge">{s.badge}</span> : null}
        </div>
        <h3 className="docs-demo-card__headline">{s.headline || DEMO_CARD_DEFAULTS.headline}</h3>
        {s.body ? <p className="docs-demo-card__body">{s.body}</p> : null}
        <div className="docs-demo-card__foot">
          <button type="button"
                  className="docs-demo-card__cta"
                  onClick={() => setClicks((n) => n + 1)}>
            {s.ctaLabel || DEMO_CARD_DEFAULTS.ctaLabel}
          </button>
          <span className="docs-demo-card__ping">
            {clicks > 0 ? `Tile state updated ×${clicks} (zero host re-render)` : 'Interactive tile ready'}
          </span>
        </div>
      </article>
    );
  },
  bindable: { eyebrow: 'text', headline: 'text', body: 'text', ctaLabel: 'text' },
  defaultSettings() {
    return DEMO_CARD_DEFAULTS;
  },
});
