import { SqlProjectTemplateSources } from '@mosetta/tenancy';
import type { IContentEntityRecord, ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it } from 'vitest';
import { managedPageOffers, readManagedPaletteRelease } from '../src/authorities/content/managedPalettePages';
import { makeManagedPaletteChanges } from '../src/authorities/content/managedPalettePlan';
import { omittedTemplatePageNames, workbenchTemplateEntries } from '../src/authorities/platform/platformWorkbenchSeed';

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
    expect(omittedTemplatePageNames('mosetta-template-v1')).toContain('mcp');
    expect(omittedTemplatePageNames('mosetta-template-v1')).toContain('workbenchTelemetry');
    expect(omittedTemplatePageNames('custom')).toBeNull();
  });

  it('discovers remaining managed template pages dynamically without hardcoded slot lists', async () => {
    const ownershipRows = [
      { kind: 'prefabs', lookup_key: 'prefabs/theme', resource_id: 'r-theme' },
      { kind: 'pages', lookup_key: 'pages/home', resource_id: 'r-home' },
      { kind: 'pages', lookup_key: 'pages/mcp', resource_id: 'r-mcp' },
      { kind: 'pages', lookup_key: 'pages/workbench', resource_id: 'r-wb' },
      { kind: 'pages', lookup_key: 'pages/workbenchDomains', resource_id: 'r-dom' },
      { kind: 'pages', lookup_key: 'pages/workbenchSecrets', resource_id: 'r-sec' },
      { kind: 'pages', lookup_key: 'pages/workbenchTelemetry', resource_id: 'r-tel' },
    ].map((row) => ({
      project_id: 'tpl-1', incarnation: 'inc-1', scope_id: 'common', access_version: 1, state: 'live', ...row,
    }));
    const row = {
      id: 'tpl-1', subdomain: 'template', namespace: 'template', status: 'active', ready: 1, mode: 'shared',
      storage_bucket: null, storage_prefix: 'projects/tpl-1', created_at: '2026-12-27T00:00:00Z', public_origin: null,
      disabled_distributions: '[]', attachments: '[]', source_key: 'src-key', source_generation: 1, revision: 1,
      ownership_rows: JSON.stringify(ownershipRows),
      managed_page_names: JSON.stringify(['mcp', 'workbench', 'workbenchDomains', 'workbenchSecrets', 'workbenchTelemetry']),
    };
    const db = {
      prepare: () => ({ bind: () => ({ first: () => Promise.resolve(row) }) }),
    } as unknown as ISqlDatabase;
    const baseManifest = [
      { kind: 'prefabs' as const, name: 'theme' },
      { kind: 'pages' as const, name: 'home' },
      { kind: 'pages' as const, name: 'workbench', locked: true },
    ];
    const selected = await new SqlProjectTemplateSources(db, (op) => op()).select(
      'template',
      baseManifest,
      { includeManagedPages: { exclude: omittedTemplatePageNames('mosetta-template-v1') ?? [] } },
    );
    expect(selected.manifest).toEqual([
      { kind: 'prefabs', name: 'theme' },
      { kind: 'pages', name: 'home' },
      { kind: 'pages', name: 'workbench', locked: true },
      { kind: 'pages', name: 'workbenchDomains', locked: true },
      { kind: 'pages', name: 'workbenchSecrets', locked: true },
    ]);
    expect(selected.ownership.map((entry) => entry.lookupKey)).toEqual([
      'prefabs/theme', 'pages/home', 'pages/workbench', 'pages/workbenchDomains', 'pages/workbenchSecrets',
    ]);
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

  it('blocks spoofed shell owners, parameterized foreign routes, query strings, and already-occupied managed routes', async () => {
    const withEditorPages = [
      shell,
      page('workbenchDomains', '/workbench/domains'),
      page('workbenchSecrets', '/workbench/secrets'),
      page('workbenchPalettes', '/workbench/palettes/{...name}'),
    ];
    for (const result of await Promise.all([
      plan('/workbench/palettes/{...name}', '@mosetta/editor', 'ext/spoof'),
      plan('/workbench/domains', '@acme/tool', 'ext/acme', withEditorPages),
      plan('/workbench/secrets', '@acme/tool', 'ext/acme', withEditorPages),
      plan('/workbench/palettes/foo', '@acme/tool', 'ext/acme', withEditorPages),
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

  it('upgrades a locked managed sub-route alongside shell wildcard routes without self-conflict while rejecting foreign route collisions', async () => {
    const editorOrigin = (entry: string) => ({ palette: '@mosetta/editor', version: '0.0.189', entry });
    const workbenchList = {
      ...page('workbenchList', '/workbench/{kind}'),
      paletteOrigin: editorOrigin('workbenchList'),
    } as unknown as IContentEntityRecord;
    const workbenchEditor = {
      ...page('workbenchEditor', '/workbench/{kind}/{name}'),
      paletteOrigin: editorOrigin('workbenchEditor'),
    } as unknown as IContentEntityRecord;
    const workbenchDomains = {
      ...page('workbenchDomains', '/workbench/domains'),
      paletteOrigin: editorOrigin('workbenchDomains'),
    } as unknown as IContentEntityRecord;
    const workbenchPalettes = {
      ...page('workbenchPalettes', '/workbench/palettes/{...name}'),
      paletteOrigin: editorOrigin('workbenchPalettes'),
    } as unknown as IContentEntityRecord;
    const existingMedia = {
      ...page('workbenchMedia', '/workbench/media'),
      paletteOrigin: { palette: '@mosetta/media-library', version: '0.0.2', entry: 'workbenchMedia' },
    } as unknown as IContentEntityRecord;
    // Intentionally place wildcard routes before the catch-all shell to verify order independence.
    const fullWorkbench = [workbenchList, workbenchEditor, workbenchDomains, workbenchPalettes, shell, existingMedia];

    const v2Document = {
      id: 'workbenchMedia', pattern: '/workbench/media', reference: '@mosetta/editor@0.0.189/page',
      children: [{ id: 'm', reference: '@mosetta/media-library@0.0.4/media', children: [] }],
    };
    const v2Release = {
      palette: '@mosetta/media-library',
      version: '0.0.4',
      source: 'media',
      bytes: new TextEncoder().encode(JSON.stringify({
        palette: '@mosetta/media-library', version: '0.0.4', format: 1,
        entries: [{ kind: 'pages', name: 'workbenchMedia', document: v2Document }],
      })),
    };
    const v2Bundle = await readManagedPaletteRelease(v2Release);
    expect(managedPageOffers(v2Bundle, fullWorkbench).entries[0]).toMatchObject({
      name: 'workbenchMedia', nameConflict: false, routeConflict: false,
    });
    expect(makeManagedPaletteChanges({
      entries: v2Bundle.entries, release: v2Release, entities: fullWorkbench, namespace: 'one',
    })).toMatchObject([{
      operation: 'publish',
      locked: true,
      pattern: '/workbench/media',
      paletteOrigin: { palette: '@mosetta/media-library', version: '0.0.4', entry: 'workbenchMedia' },
    }]);

    // Nested literal sub-route under /workbench/{kind}/{name} is allowed for a connected palette.
    const nested = await plan('/workbench/telemetry/catalog', telemetry, 'telemetry', [workbenchList, workbenchEditor, shell]);
    expect(nested.conflict).toBe(false);
    expect(nested.apply()).toMatchObject([{ pattern: '/workbench/telemetry/catalog', operation: 'add', locked: true }]);

    // Foreign palette colliding with existing /workbench/media, /workbench/domains, /workbench/palettes/*,
    // or shell wildcard shapes must still fail with ROUTE_IN_USE.
    for (const blocked of await Promise.all([
      plan('/workbench/media', '@acme/other', 'ext/acme', fullWorkbench),
      plan('/workbench/domains', '@acme/other', 'ext/acme', fullWorkbench),
      plan('/workbench/palettes/foo', '@acme/other', 'ext/acme', fullWorkbench),
      plan('/workbench/{slug}', '@acme/other', 'ext/acme', fullWorkbench),
      plan('/workbench/{slug}/{id}', '@acme/other', 'ext/acme', fullWorkbench),
    ])) {
      expect(blocked.conflict).toBe(true);
      expect(() => blocked.apply()).toThrow('Route already occupied');
    }

    // Standalone locked parameterized route without a matching /{prefix}/{...rest} shell stays frozen.
    const lockedBlog = {
      ...page('blogPost', '/blog/{slug}'),
      paletteOrigin: { palette: '@acme/blog', version: '1.0.0', entry: 'blogPost' },
    } as unknown as IContentEntityRecord;
    const blogCollision = await plan('/blog/about', '@acme/other', 'ext/acme', [lockedBlog]);
    expect(blogCollision.conflict).toBe(true);
    expect(() => blogCollision.apply()).toThrow('Route already occupied');
  });
});
