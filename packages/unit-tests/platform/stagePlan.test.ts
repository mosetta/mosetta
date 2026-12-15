import { expect, it } from 'vitest';
import { platformPlan } from '../../../tools/system-pages/stage.mjs';

it('requires published independent releases before migrating the platform project', () => {
  const names = ['@mosetta/blog-kit', '@mosetta/ui-kit-react', '@mosetta/i18n-kit', '@mosetta/editor', '@mosetta/platform'];
  const palettes = Object.fromEntries(names.map((name) => [name, { latest: '1.2.3' }]));
  expect(platformPlan({ palettes })).toMatchObject({ editor: '1.2.3', platform: '1.2.3' });
  for (const name of names) {
    expect(() => platformPlan({ palettes: { ...palettes, [name]: undefined } })).toThrow('Publish ' + name);
  }
  expect(() => platformPlan({ palettes: { ...palettes, '@mosetta/platform': { latest: '../' } } })).toThrow('Publish @mosetta/platform');
});
