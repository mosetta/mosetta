/**
 * @doc Card grid tile
 *
 * Responsive Fumadocs-style grid of navigation cards with subtle icon badges, descriptions, and
 * hover affordances. Used on the docs homepage and via fenced `cards` blocks inside guides.
 */

import { useMemo } from 'react';
import type { CSSProperties } from 'react';
import { defineComponentSide, Link, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/inline.css';
import './cardGrid.styles.css';
import { CARD_GRID_DEFAULTS, CardGridCodec } from './cardGridCommon';
import type { ICardGridSettings } from './cardGridCommon';

const ICON_GLYPHS: Readonly<Record<string, string>> = {
  rocket: '⚡',
  layers: '◫',
  tree: '⌘',
  server: '⛁',
  database: '⛃',
  shield: '◈',
  code: '‹›',
  blocks: '❖',
  compass: '✦',
  package: '▣',
  arrow: '→',
};

export default defineComponentSide<ICardGridSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<ICardGridSettings>();
    const items = useMemo(() => CardGridCodec.parse(s.itemsJson), [s.itemsJson]);
    const cols = Number.isFinite(s.columns) ? Math.max(1, Math.min(4, s.columns)) : 3;
    if (!items.length) return null;

    return (
      <section {...styler.part('root')}
               className="dui-root docs-cards-section">
        {s.heading ? <h2 className="docs-cards-section__heading"><Inline text={s.heading} /></h2> : null}
        <div className="docs-cards"
             style={{ '--docs-card-cols': String(cols) } as CSSProperties}>
          {items.map((item) => (
            <Link key={`${item.href}-${item.title}`}
                  href={item.href}
                  className="docs-card">
              <div className="docs-card__top">
                <span className="docs-card__icon"
                      aria-hidden="true">
                  {ICON_GLYPHS[item.icon] ?? ICON_GLYPHS.blocks}
                </span>
                {item.badge ? <span className="docs-card__badge">{item.badge}</span> : null}
              </div>
              <h3 className="docs-card__title">
                <span><Inline text={item.title} /></span>
                <span className="docs-card__arrow"
                      aria-hidden="true">→</span>
              </h3>
              {item.description ? <p className="docs-card__desc"><Inline text={item.description} /></p> : null}
            </Link>
          ))}
        </div>
      </section>
    );
  },
  bindable: { heading: 'text' },
  defaultSettings() {
    return CARD_GRID_DEFAULTS;
  },
});
