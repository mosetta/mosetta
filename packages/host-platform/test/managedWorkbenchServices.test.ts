import type { IContentEntityRecord } from '@mosetta/tenancy';
import { describe, expect, it } from 'vitest';
import { managedPageOffers, readManagedPaletteRelease } from '../src/authorities/content/managedPalettePages';
import { makeManagedPaletteChanges } from '../src/authorities/content/managedPalettePlan';
import { workbenchTemplateEntries } from '../src/authorities/platform/platformWorkbenchSeed';

function page(name: string, pattern: string): IContentEntityRecord {
  return {
    name, kind: 'pages', locked: true, liveRev: 1, versions: [{ rev: 1, pattern }], drafts: [],
    ownership: { resourceId: name },
  } as unknown as IContentEntityRecord;
}

const shell = page('workbench', '/workbench/{...rest}');
const version = '0.0.1';
const telemetry = '@mosetta/telemetry';
const route = '/workbench/telemetry';

async function plan(...[pattern, palette = telemetry, source = 'host', entities = [shell]]: [string, string?, string?, IContentEntityRecord[]?]) {
  const name = 'managedPage';
  const document = { id: name, pattern, reference: '@mosetta/editor@0.0.130/page', children: [] };
  const entry = { kind: 'pages' as const, name, document };
  const bytes = new TextEncoder().encode(JSON.stringify({ palette, version, format: 1, entries: [entry] }));
  const release = { palette, version, source, bytes };
  const bundle = await readManagedPaletteRelease(release);
  const offer = managedPageOffers(bundle, entities);
  return {
    conflict: offer.entries[0].routeConflict,
    apply: (override?: string) => makeManagedPaletteChanges({
      entries: bundle.entries, release, entities, namespace: 'one',
      selection: { digest: offer.digest, entries: [{ kind: entry.kind, name, pattern: override }] },
    }),
  };
}

describe('managed Workbench application routes', () => {
  it('leaves old telemetry pages out of new system projects only', () => {
    const templateEntities = ['workbench', 'workbenchEditor', 'workbenchTelemetry', 'workbenchTelemetryEvents',
      'workbenchTelemetryMetrics', 'workbenchTelemetryCatalog'].map((name) => ({ kind: 'pages' as const, name, locked: true }));
    expect(workbenchTemplateEntries({ configurationId: 'mosetta-template-v1', templateEntities })).toEqual(templateEntities.slice(0, 2));
    expect(workbenchTemplateEntries({ configurationId: 'custom', templateEntities })).toEqual(templateEntities);
  });

  it.each([
    [route, telemetry, 'telemetry'],
    [route + '/catalog', telemetry, 'telemetry'],
    [route + '/events', telemetry, 'ext/telemetry'],
    ['/workbench/experiments', '@mosetta/experiments', 'experiments'],
    ['/workbench/experiments', '@mosetta/experiments', 'ext/demo'],
    [route + '/metrics', telemetry, 'host'],
    ['/workbench/forge', '@mosetta/forge', 'forge'],
    ['/workbench/media', '@mosetta/media-library', 'media'],
    ['/workbench/media', '@mosetta/media-library', 'ext/demo'],
    ['/workbench/my-tool', '@acme/my-tool', 'ext/acme'],
    ['/workbench/my-tool/settings', '@acme/my-tool', 'ext/acme'],
    ['/workbench/palettes/{...name}', '@mosetta/editor', 'editor'],
    ['/workbench/api/{...rest}', '@mosetta/editor', 'editor'],
    ['/workbench/domains', '@mosetta/editor', 'editor'],
    ['/workbench/secrets', '@mosetta/editor', 'editor'],
    ['/workbench/scopes/{...rest}', '@mosetta/editor', 'editor'],
    ['/workbench/people/{...rest}', '@mosetta/editor', 'host'],
    ['/workbench/roles/{...rest}', '@mosetta/editor', 'editor'],
    ['/workbench/memory', '@mosetta/editor', 'editor'],
    ['/workbench/assistant', '@mosetta/editor', 'editor'],
  ])('installs %s for %s from %s without unlocking the shell', async (pattern, palette, source) => {
    const result = await plan(pattern, palette, source);
    expect(result.conflict).toBe(false);
    expect(result.apply()).toMatchObject([{ pattern, operation: 'add', locked: true, paletteOrigin: { palette } }]);
  });

  it('reserves core editor slots and blocks query-string or occupied Workbench routes', async () => {
    for (const result of await Promise.all([
      plan('/workbench/pages', '@acme/tool', 'ext/acme'),
      plan('/workbench/pages/sub', '@acme/tool', 'ext/acme'),
      plan('/workbench/prefabs', '@acme/tool', 'ext/acme'),
      plan('/workbench/palettes', '@acme/tool', 'ext/acme'),
      plan('/workbench/palettes/{...name}', '@mosetta/editor', 'ext/spoof'),
      plan('/workbench/api', '@acme/tool', 'ext/acme'),
      plan('/workbench/domains', '@acme/tool', 'ext/acme'),
      plan('/workbench/secrets', '@acme/tool', 'ext/acme'),
      plan('/workbench/scopes', '@acme/tool', 'ext/acme'),
      plan('/workbench/people', '@acme/tool', 'ext/acme'),
      plan('/workbench/roles', '@acme/tool', 'ext/acme'),
      plan('/workbench/memory', '@acme/tool', 'ext/acme'),
      plan('/workbench/assistant', '@acme/tool', 'ext/acme'),
      plan('/workbench/{kind}', '@acme/tool', 'ext/acme'),
      plan('/workbench/{kind}/{name}', '@acme/tool', 'ext/acme'),
      plan('/workbench/{...rest}', '@mosetta/editor', 'editor'),
      plan('/workbench/{...rest}', '@acme/tool', 'ext/acme'),
      plan(route + '?view=foo', telemetry, 'telemetry'),
      plan(route, telemetry, 'telemetry', [shell, page('legacy', route)]),
      plan('/workbench/my-tool', '@acme/tool', 'ext/acme', [shell, page('customTool', '/workbench/my-tool')]),
    ])) {
      expect(result.conflict).toBe(true);
      expect(() => result.apply()).toThrow('Route already occupied');
    }
  });

  it('hands off legacy @mosetta/editor workbenchMedia and locked PRIMARY_TILE_HOST pages seamlessly without NAME_IN_USE', async () => {
    const legacyMedia = {
      ...page('workbenchMedia', '/workbench/media'),
      paletteOrigin: { palette: '@mosetta/editor', version: '0.0.172', entry: 'workbenchMedia' },
    } as unknown as IContentEntityRecord;
    const document = {
      id: 'workbenchMedia', pattern: '/workbench/media', reference: '@mosetta/editor@0.0.172/page',
      children: [{ id: 'shell', reference: '@mosetta/editor@live/workbench/prefab', children: [{ id: 'm', reference: '@mosetta/media-library@0.0.1/media', children: [] }] }],
    };
    const entry = { kind: 'pages' as const, name: 'workbenchMedia', document };
    const bytes = new TextEncoder().encode(JSON.stringify({ palette: '@mosetta/media-library', version: '0.0.2', format: 1, entries: [entry] }));
    const release = { palette: '@mosetta/media-library', version: '0.0.2', source: 'ext/media-project', bytes };
    const bundle = await readManagedPaletteRelease(release);

    const offer = managedPageOffers(bundle, [shell, legacyMedia]);
    expect(offer.entries[0]).toMatchObject({ name: 'workbenchMedia', nameConflict: false, routeConflict: false });
    const changes = makeManagedPaletteChanges({
      entries: bundle.entries, release, entities: [shell, legacyMedia], namespace: 'one',
      selection: { digest: offer.digest, entries: [{ kind: 'pages', name: 'workbenchMedia' }] },
    });
    expect(changes).toMatchObject([{
      operation: 'publish',
      locked: true,
      pattern: '/workbench/media',
      paletteOrigin: { palette: '@mosetta/media-library', version: '0.0.2', entry: 'workbenchMedia' },
    }]);

    // Same-palette locked page previously installed from PRIMARY_TILE_HOST hands off cleanly to new project/ext source.
    const oldTelemetry = {
      ...page('workbenchTelemetry', '/workbench/telemetry'),
      paletteOrigin: { palette: '@mosetta/telemetry', version: '0.1.2', entry: 'workbenchTelemetry' },
    } as unknown as IContentEntityRecord;
    const telEntry = {
      kind: 'pages' as const,
      name: 'workbenchTelemetry',
      document: { id: 'workbenchTelemetry', pattern: '/workbench/telemetry', reference: '@mosetta/editor@0.0.172/page', children: [] },
    };
    const telRelease = {
      palette: '@mosetta/telemetry',
      version: '0.1.3',
      source: 'telemetry',
      bytes: new TextEncoder().encode(JSON.stringify({ palette: '@mosetta/telemetry', version: '0.1.3', format: 1, entries: [telEntry] })),
    };
    const telBundle = await readManagedPaletteRelease(telRelease);
    const telOffer = managedPageOffers(telBundle, [shell, oldTelemetry]);
    expect(telOffer.entries[0]).toMatchObject({ name: 'workbenchTelemetry', nameConflict: false, routeConflict: false });
    const telChanges = makeManagedPaletteChanges({
      entries: telBundle.entries, release: telRelease, entities: [shell, oldTelemetry], namespace: 'one',
      selection: { digest: telOffer.digest, entries: [{ kind: 'pages', name: 'workbenchTelemetry' }] },
    });
    expect(telChanges).toMatchObject([{
      operation: 'publish',
      locked: true,
      pattern: '/workbench/telemetry',
      paletteOrigin: { palette: '@mosetta/telemetry', version: '0.1.3', entry: 'workbenchTelemetry' },
    }]);

    // Custom non-editor page at /workbench/media must still conflict and never be overwritten.
    const customMedia = page('customMedia', '/workbench/media');
    const customOffer = managedPageOffers(bundle, [shell, customMedia]);
    expect(customOffer.entries[0].routeConflict).toBe(true);
  });
});
