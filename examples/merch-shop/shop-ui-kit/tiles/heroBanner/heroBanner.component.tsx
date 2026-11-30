import type { CSSProperties } from 'react';
import { defineComponentSide, useSettings } from '@mosetta/react';
import type { IHeroBannerSettings } from './heroBanner.settings';
import './heroBanner.styles.css';

export default defineComponentSide<IHeroBannerSettings>({
  Component() {
    const {
      eyebrow,
      title,
      subtitle,
      ctaLabel,
      ctaHref,
      accentColor,
    } = useSettings<IHeroBannerSettings>();

    const style = { '--hero-accent': accentColor || '#2563eb' } as CSSProperties;

    return (
      <section className="hero-banner"
               style={style}>
        <div className="hero-banner__inner">
          {eyebrow ? <span className="hero-banner__eyebrow">{eyebrow}</span> : null}
          <h1 className="hero-banner__title">{title}</h1>
          {subtitle ? <p className="hero-banner__subtitle">{subtitle}</p> : null}
          {ctaLabel ? (
            <div className="hero-banner__actions">
              <a className="hero-banner__cta"
                 href={ctaHref || '/catalog'}>
                {ctaLabel}
              </a>
            </div>
          ) : null}
        </div>
      </section>
    );
  },
  bindable: {
    eyebrow: 'text',
    title: 'text',
    subtitle: 'text',
    ctaLabel: 'text',
  },
  defaultSettings() {
    return {
      eyebrow: 'Two-Palette Open Showcase',
      title: 'Wear the open web protocol.',
      subtitle: 'Heavyweight tees, embroidered hoodies, vinyl sticker packs, and desk mats — composed from two independent Mosetta tile palettes.',
      ctaLabel: 'Browse Catalog',
      ctaHref: '/catalog',
      accentColor: '#2563eb',
    };
  },
});
