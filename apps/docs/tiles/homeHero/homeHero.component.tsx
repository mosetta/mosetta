/**
 * @doc Docs home hero tile
 *
 * Fumadocs-inspired hero banner for the documentation homepage with ambient indigo/teal glow,
 * quickstart command copy pill, navigation CTAs, and the Mosetta mosaic illustration.
 */

import { useState } from 'react';
import { defineComponentSide, Link, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './homeHero.styles.css';
import { HOME_HERO_DEFAULTS } from './homeHeroCommon';
import type { IHomeHeroSettings } from './homeHeroCommon';

export default defineComponentSide<IHomeHeroSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IHomeHeroSettings>();
    const [copied, setCopied] = useState(false);

    const command = s.command || HOME_HERO_DEFAULTS.command;
    const primaryLabel = (s.primaryLabel || HOME_HERO_DEFAULTS.primaryLabel).trim();
    const primaryHasArrow = /[→↗]$/.test(primaryLabel);
    const copyCommand = (): void => {
      void navigator.clipboard?.writeText(command).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
        () => {
          // safe: clipboard may be unavailable in restricted contexts
        },
      );
    };

    return (
      <section {...styler.part('root')}
               className="dui-root docs-hero">
        <div className="docs-hero__grid">
          <div>
            <span className="docs-hero__badge">
              <span className="docs-hero__dot"
                    aria-hidden="true" />
              {s.badge || HOME_HERO_DEFAULTS.badge}
            </span>
            <h1 className="docs-hero__title">{s.title || HOME_HERO_DEFAULTS.title}</h1>
            <p className="docs-hero__subtitle">{s.subtitle || HOME_HERO_DEFAULTS.subtitle}</p>
            <div className="docs-hero__actions">
              <Link href={s.primaryHref || HOME_HERO_DEFAULTS.primaryHref}
                    className="docs-hero__btn docs-hero__btn--primary">
                <span>{primaryLabel}</span>
                {!primaryHasArrow ? <span aria-hidden="true">→</span> : null}
              </Link>
              <Link href={s.secondaryHref || HOME_HERO_DEFAULTS.secondaryHref}
                    className="docs-hero__btn docs-hero__btn--secondary">
                {s.secondaryLabel || HOME_HERO_DEFAULTS.secondaryLabel}
              </Link>
            </div>
            <div className="docs-hero__cmd">
              <span className="docs-hero__cmd-prefix"
                    aria-hidden="true">$</span>
              <span>{command}</span>
              <button type="button"
                      className="docs-hero__cmd-copy"
                      onClick={copyCommand}>
                {copied ? 'Copied ✓' : 'Copy'}
              </button>
            </div>
          </div>

          {s.imageSrc ? (
            <div className="docs-hero__visual">
              <img className="docs-hero__img"
                   src={s.imageSrc}
                   alt={s.imageAlt || HOME_HERO_DEFAULTS.imageAlt} />
            </div>
          ) : null}
        </div>
      </section>
    );
  },
  bindable: { badge: 'text', title: 'text', subtitle: 'text', primaryLabel: 'text', secondaryLabel: 'text', imageAlt: 'text' },
  defaultSettings() {
    return HOME_HERO_DEFAULTS;
  },
});
