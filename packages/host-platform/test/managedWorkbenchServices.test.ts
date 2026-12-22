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
    [route, telemetry], [route + '/catalog', telemetry], [route + '/events', telemetry],
    ['/workbench/experiments', '@mosetta/experiments'],
    [route + '/metrics', telemetry], ['/workbench/forge', '@mosetta/forge'],
    ['/workbench/media', '@mosetta/media-library'],
    ['/workbench/palettes/{...name}', '@mosetta/editor'],
    ['/workbench/api/{...rest}', '@mosetta/editor'],
    ['/workbench/domains', '@mosetta/editor'],
    ['/workbench/secrets', '@mosetta/editor'],
    ['/workbench/scopes/{...rest}', '@mosetta/editor'],
    ['/workbench/people/{...rest}', '@mosetta/editor'],
    ['/workbench/roles/{...rest}', '@mosetta/editor'],
    ['/workbench/memory', '@mosetta/editor'],
    ['/workbench/assistant', '@mosetta/editor'],
  ])('installs the platform release in %s without unlocking the shell', async (pattern, palette) => {
    const result = await plan(pattern, palette);
    expect(result.conflict).toBe(false);
    expect(result.apply()).toMatchObject([{ pattern, operation: 'add', locked: true, paletteOrigin: { palette } }]);
    expect(() => result.apply('/workbench/custom-blocked')).toThrow('Route already occupied');
  });

  it('protects the shell against namesakes, foreign routes and occupied pages', async () => {
    for (const result of await Promise.all([
      plan('/workbench/media', '@mosetta/media-library', 'ext/demo'),
      plan('/workbench/media', '@mosetta/editor'),
      plan('/workbench/media', '@demo/other'),
      plan('/workbench/experiments', '@mosetta/experiments', 'ext/demo'),
      plan('/workbench/experiments', '@demo/other'),
      plan(route, telemetry, 'ext/demo'), plan(route, telemetry, 'project'), plan(route, '@demo/other'),
      plan(route + '?view=foo'), plan('/workbench/forge'), plan('/workbench/{...rest}'),
      plan(route, telemetry, 'host', [shell, page('legacy', route)]),
    ])) {
      expect(result.conflict).toBe(true);
      expect(() => result.apply()).toThrow('Route already occupied');
    }
  });

  it('hands off legacy @mosetta/editor workbenchMedia seamlessly to @mosetta/media-library without displacing custom routes', async () => {
    const legacyMedia = {
      ...page('workbenchMedia', '/workbench/media'),
      paletteOrigin: { palette: '@mosetta/editor', version: '0.0.172', entry: 'workbenchMedia' },
    } as unknown as IContentEntityRecord;
    const document = {
      id: 'workbenchMedia', pattern: '/workbench/media', reference: '@mosetta/editor@0.0.172/page',
      children: [{ id: 'shell', reference: '@mosetta/editor@live/workbench/prefab', children: [{ id: 'm', reference: '@mosetta/media-library@0.0.1/media', children: [] }] }],
    };
    const entry = { kind: 'pages' as const, name: 'workbenchMedia', document };
    const bytes = new TextEncoder().encode(JSON.stringify({ palette: '@mosetta/media-library', version: '0.0.1', format: 1, entries: [entry] }));
    const release = { palette: '@mosetta/media-library', version: '0.0.1', source: 'host', bytes };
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
      paletteOrigin: { palette: '@mosetta/media-library', version: '0.0.1', entry: 'workbenchMedia' },
    }]);

    // Custom non-editor page at /workbench/media must still conflict and never be overwritten.
    const customMedia = page('customMedia', '/workbench/media');
    const customOffer = managedPageOffers(bundle, [shell, customMedia]);
    expect(customOffer.entries[0].routeConflict).toBe(true);
  });
});
