import { describe, expect, it, vi } from 'vitest';
import { createRootRenderer } from '../src/ssr/ssr';
import { renderPage } from '../src/renderNode';

const ROOT = '@acme/layout@1.2.3/main';
const SWITCH = '@acme/user@1.0.0/switch';
const HERO = '@acme/theme:hero';
const PROMO = '@other/geo:hero';
const catalog = [
  { id: ROOT + '/component' },
  { id: ROOT + '/script' },
  { id: SWITCH + '/component', variantSlotSwitch: { settingKey: 'key', defaultBranchKey: 'otherwise' } },
  { id: '@acme/user@1.0.0/outer/component', assets: ['outer.css'], definesSlots: ['theme.outer'] },
  { id: '@acme/user@1.0.0/guest/component', extendsSlot: { target: 'theme.outer' } },
  { id: '@acme/user@1.0.0/control/component', assets: ['control.css'] },
  { id: '@acme/user@1.0.0/sale/component', assets: ['sale.css'] },
  { id: '@acme/user@1.0.0/terms/component' },
];

function tile(slot: string, id: string) {
  return { id, slot, reference: '@acme/user@1.0.0/' + id, children: [] };
}

const page = {
  id: 'page', reference: ROOT, pattern: '/', ssr: true,
  children: [{
    id: 'one', reference: SWITCH, settings: { key: HERO, otherwise: 'regular' },
    children: [
      {
        id: 'two', reference: SWITCH + '/component', settings: { key: PROMO, otherwise: 'control' }, slot: 'campaign', lazy: true,
        children: [tile('control', 'control'), tile('discount', 'sale'), tile('discount', 'terms')],
      },
      tile('regular', 'outer'),
    ],
  }],
};

describe('variant composition', () => {
  it('slices nested lazy branches before SPA catalog and extension discovery without changing the shared page', async () => {
    const renderShell = vi.fn();
    const renderer = createRootRenderer({ substitutions: {}, renderShell });
    const env = { PAGE: page, PROVIDERS: [{ modules: catalog }] };
    async function documentFor(word: string) {
      const headers = { 'X-Mosetta-Variants': word };
      const response = await renderer.fetch(new Request('https://site.test/?__mosetta_doc=1', { headers }), env);
      expect(response.headers.get('x-mosetta-document')).toBe('1');
      return response.text();
    }
    const [discount, control, fallback] = await Promise.all([
      documentFor(HERO + '=campaign,' + PROMO + '=discount'),
      documentFor(HERO + '=campaign,' + PROMO + '=unknown'),
      documentFor(''),
    ]);
    expect(discount).toContain('sale.css');
    expect(discount).toContain('/terms/component');
    expect(discount).not.toMatch(/outer|control\.css|guest/);
    expect(JSON.parse(discount)).toMatchObject({ variants: { [HERO]: 'campaign', [PROMO]: 'discount' } });
    expect(control).toContain('control.css');
    expect(control).not.toMatch(/outer|sale\.css|guest/);
    expect(fallback).toContain('outer.css');
    expect(fallback).toContain('/guest/component');
    expect(fallback).not.toMatch(/control\.css|sale\.css|"variants"/);
    expect(page.children[0].children).toHaveLength(2);
    expect(renderShell).not.toHaveBeenCalled();
  });

  it('keeps only the default branch in a static shell and leaves editor preview intact', () => {
    const options = { catalog, providerOrigin: '' };
    const html = renderPage(page, options);
    expect(html).toContain('outer.css');
    expect(html).not.toMatch(/control\.css|sale\.css/);
    const preview = renderPage(page, { ...options, preview: true });
    expect(preview).toContain('control.css');
    expect(preview).toContain('sale.css');
  });
});
