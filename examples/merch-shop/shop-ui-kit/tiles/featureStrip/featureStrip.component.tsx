import { defineComponentSide, useSettings } from '@mosetta/react';
import type { IFeatureStripSettings } from './featureStrip.settings';
import './featureStrip.styles.css';

export default defineComponentSide<IFeatureStripSettings>({
  Component() {
    const {
      item1Title,
      item1Body,
      item2Title,
      item2Body,
      item3Title,
      item3Body,
    } = useSettings<IFeatureStripSettings>();

    const items = [
      { id: '01', title: item1Title, body: item1Body },
      { id: '02', title: item2Title, body: item2Body },
      { id: '03', title: item3Title, body: item3Body },
    ];

    return (
      <section className="feature-strip"
               aria-label="Key highlights">
        <div className="feature-strip__grid">
          {items.map((item) => (
            <article key={item.id}
                     className="feature-strip__card">
              <span className="feature-strip__index">{item.id}</span>
              <h2 className="feature-strip__title">{item.title}</h2>
              <p className="feature-strip__body">{item.body}</p>
            </article>
          ))}
        </div>
      </section>
    );
  },
  bindable: {
    item1Title: 'text',
    item1Body: 'text',
    item2Title: 'text',
    item2Body: 'text',
    item3Title: 'text',
    item3Body: 'text',
  },
  defaultSettings() {
    return {
      item1Title: 'Modular Tiles',
      item1Body: 'Compose presentation tiles from shop-ui with commerce tiles from merch-store on any page without coupling repos.',
      item2Title: 'Zero Lock-In',
      item2Body: 'Export pages, settings, and SQLite state as a standard .tar.gz archive or ship a client-only static SPA anywhere.',
      item3Title: 'Instant Publishing',
      item3Body: 'Every palette builds immutable SRI-verified modules plus an interactive showcase page ready to connect by URL.',
    };
  },
});
