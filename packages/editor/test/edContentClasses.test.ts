import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import { EditorRequestError } from '../src/errors';
import { ApiContentClient, ApiOffersModel } from '../tiles/content/apiClient';
import { BlockPickerModel } from '../tiles/content/blockPickerModel';
import { CatalogService } from '../tiles/content/contentCatalog';
import { ContentToolsSupport } from '../tiles/content/contentToolsSupport';
import { DevTileCreatorClient, NewTileModel } from '../tiles/content/newTileModel';
import { SchemaFieldsModel } from '../tiles/content/nodeSettingsSchemaModel';
import { PaletteServerClient, PaletteServerModel } from '../tiles/content/paletteServerClient';

describe('SchemaFieldsModel', () => {
  it('parses enum, boolean, number/integer, color, and string JSON Schema properties', () => {
    const fields = SchemaFieldsModel.fieldsOf({
      properties: {
        variant: { type: 'string', enum: ['solid', 'ghost'], default: 'solid' },
        visible: { type: 'boolean', default: true },
        columns: { type: 'integer', minimum: 1, maximum: 6, default: 3 },
        opacity: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
        accentColor: { type: 'string', default: '#537eff' },
        badgeTint: { type: 'string', default: '#24bfa8' },
        headline: { type: 'string', description: 'Main heading' },
        ignored: { type: 'object' },
      },
    });
    expect(fields.map((f) => [f.key, f.kind])).toEqual([
      ['variant', 'enum'],
      ['visible', 'boolean'],
      ['columns', 'number'],
      ['opacity', 'number'],
      ['accentColor', 'color'],
      ['badgeTint', 'color'],
      ['headline', 'string'],
    ]);
    expect(fields.find((f) => f.key === 'columns')?.step).toBe(1);
    expect(fields.find((f) => f.key === 'opacity')?.step).toBe(0.1);
    expect(SchemaFieldsModel.isHexColor('#a1B2c3')).toBe(true);
    expect(SchemaFieldsModel.isHexColor('red')).toBe(false);
    expect(SchemaFieldsModel.fieldsOf(null)).toEqual([]);
  });
});

describe('ApiOffersModel and ApiContentClient', () => {
  it('parses module parts, validates routes, and deduplicates address storage names', () => {
    expect(ApiOffersModel.moduleParts('shop@1.2.0/orders/server')).toEqual({
      palette: 'shop',
      name: 'orders',
      version: '1.2.0',
    });
    expect(ApiOffersModel.routeProblem('hooks/pay')).toBe('A route starts with /');
    expect(ApiOffersModel.routeProblem('/bad route')).toBe('A route has no spaces');
    expect(ApiOffersModel.routeProblem('/__mosetta__/internal')).toBe('This route belongs to the site\'s host');
    expect(ApiOffersModel.routeProblem('/hooks/stripe')).toBeNull();
    expect(ApiOffersModel.addressNameOf('/hooks/stripe', new Set(['hooksStripe']))).toBe('hooksStripe2');
    expect(ApiOffersModel.addressNameOf('/123', new Set())).toBe('api123');
  });

  it('throws EditorRequestError on HTTP failure or structured ok:false responses', async () => {
    const httpFail = new ApiContentClient(vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 502 }))));
    await expect(httpFail.listOffers()).rejects.toSatisfy((err: unknown) => AppError.isAppError(err, 'EDITOR_REQUEST_ERROR') && err instanceof EditorRequestError);

    const refused = new ApiContentClient(vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: false, issues: ['bad route', 'dup'] }), { status: 200 }))));
    await expect(refused.callAction('a@1.0.0/content/server', 'createPage', {})).rejects.toThrow('bad route; dup');
  });
});

describe('PaletteServerModel and PaletteServerClient', () => {
  it('sorts read-only tools before mutating tools and wraps failed host requests in EditorRequestError', async () => {
    const tools = PaletteServerModel.toolsOf('@mosetta/editor/content', [
      {
        module: '@mosetta/editor@0.0.1/content/server',
        actions: [
          { name: 'a', description: '', input: {}, tool: 'write_z', readOnly: false },
          { name: 'b', description: '', input: {}, tool: 'read_b', readOnly: true },
          { name: 'c', description: '', input: {}, tool: 'read_a', readOnly: true },
        ],
      },
    ]);
    expect(tools).toEqual([
      { name: 'read_a', changes: false },
      { name: 'read_b', changes: false },
      { name: 'write_z', changes: true },
    ]);
    expect(PaletteServerModel.hostOf('https://assistant.example.com/path')).toBe('assistant.example.com');
    expect(PaletteServerModel.hostOf('not a url')).toBe('not a url');

    const client = new PaletteServerClient(vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'FORBIDDEN' } }), { status: 403 }))));
    await expect(client.ask('/__mosetta__/services')).rejects.toSatisfy((err: unknown) => err instanceof EditorRequestError && err.status === 403);
  });
});

describe('NewTileModel and DevTileCreatorClient', () => {
  it('resolves primary file paths and maps HTTP status error messages', async () => {
    const draft = NewTileModel.presetDraftOf('interactive', 'heroBanner');
    expect(NewTileModel.activePresetOf(draft)).toBe('interactive');
    expect(NewTileModel.extractErrorMessage(null, 409, 'heroBanner')).toBe('Tile "heroBanner" already exists.');

    const client = new DevTileCreatorClient(vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      files: ['tiles/heroBanner/heroBanner.component.tsx', 'tiles/heroBanner/heroBanner.settings.ts'],
    }), { status: 200 }))));
    const outcome = await client.createTile({ endpoint: '/__mosetta__/dev/create-tile', projectRoot: '/repo/app' }, draft);
    expect(outcome).toEqual({
      ok: true,
      created: {
        name: 'heroBanner',
        files: ['tiles/heroBanner/heroBanner.component.tsx', 'tiles/heroBanner/heroBanner.settings.ts'],
        primaryRelative: 'tiles/heroBanner/heroBanner.component.tsx',
        primaryAbsolute: '/repo/app/tiles/heroBanner/heroBanner.component.tsx',
      },
    });
  });

  it('only probes local dev tile scaffolding for local-dev sessions', () => {
    expect(NewTileModel.supportsDevTileCreator({ signedIn: { via: 'local', login: 'Developer' } })).toBe(true);
    expect(NewTileModel.supportsDevTileCreator({ signedIn: { via: 'password', login: 'owner@example.com' } })).toBe(false);
    expect(NewTileModel.supportsDevTileCreator({ signedIn: null })).toBe(false);
    expect(NewTileModel.supportsDevTileCreator(null)).toBe(false);
  });
});

describe('BlockPickerModel and ContentToolsSupport', () => {
  it('filters roots and internals and groups recent items first', () => {
    const comp = {
      id: 'ui@1.0.0/card',
      reference: { namespace: 'ui', type: 'component', name: 'card', version: '1.0.0' },
      hasEditor: true,
    } as any;
    const root = {
      id: 'ui@1.0.0/page',
      reference: { namespace: 'ui', type: 'component', name: 'page', version: '1.0.0' },
      hasEditor: false,
      isRoot: true,
    } as any;
    const items = BlockPickerModel.buildItems({
      components: [comp, root],
      libraryPrefabs: [],
      projectPrefabs: [],
      projectNamespace: 'site',
      specimen: false,
      editingPrefab: false,
    });
    expect(items).toHaveLength(1);
    const groups = BlockPickerModel.buildGroups(items, items, [comp.id]);
    expect([...groups.keys()]).toEqual(['recently used', 'ui']);
  });

  it('strips draft working fields and enforces byte ceiling in ContentToolsSupport', async () => {
    const stripped = ContentToolsSupport.contentOf({ id: 'p', seq: 4, history: [], redo: [], pattern: '/a', children: [] });
    expect(stripped).toEqual({ id: 'p', pattern: '/a', children: [] });
    expect(ContentToolsSupport.doorRefusal(403, { error: { message: 'denied' } })).toBe('the host answered 403: denied');
    const big = new Response(new Uint8Array(10));
    await expect(ContentToolsSupport.bytesUpTo(big, 4)).rejects.toThrow('20 MB');
  });

  it('throws EditorRequestError from CatalogService when primary host fails', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response('down', { status: 503 }))) as typeof fetch;
    try {
      const catalog = new CatalogService([{ key: 'primary', publicBase: 'https://primary.test/' }]);
      await expect(catalog.descriptors()).rejects.toSatisfy((err: unknown) => err instanceof EditorRequestError && err.status === 503);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('reads the pinned site catalogue through the host callback', async () => {
    const origin = 'https://site.test';
    const mirror = '/__mosetta__/external-code/custom/release/';
    const manifest = { version: 1, pkg: 'example', release: '1.0.0', entities: [{
      id: 'example@1.0.0/block/component',
      reference: { namespace: 'example', version: '1.0.0', name: 'block', type: 'component' },
    }] };
    const fetchSite = vi.fn((path: string) => Promise.resolve(Response.json(path.endsWith('/index.json')
      ? { version: 1, palettes: { example: { latest: '1.0.0', versions: ['1.0.0'] } } }
      : manifest)));
    const catalog = new CatalogService([{ key: 'ext/custom', publicBase: origin + mirror }], { origin, fetch: fetchSite, code: null });
    expect(await catalog.entries()).toMatchObject([{ id: 'example@1.0.0/block/component' }]);
    expect(fetchSite.mock.calls.map(([path]) => path)).toEqual([`${mirror}index.json`, `${mirror}example@1.0.0/manifest.json`]);
  });
});
