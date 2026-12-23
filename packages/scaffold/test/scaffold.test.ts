import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PACKAGE_NAME_RE,
  PROJECT_TEMPLATES,
  ProjectScaffold,
  ScaffoldConflictError,
  ScaffoldNames,
  ScaffoldWriter,
  TILE_NAME_RE,
  TileScaffold,
  WorkbenchScaffold,
} from '../src/scaffold';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-scaffold-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@mosetta/scaffold validation & naming', () => {
  it('validates lowerCamelCase tile names matching build discovery', () => {
    expect(TILE_NAME_RE.source).toBe('^[a-z][A-Za-z0-9]*$');
    expect(ScaffoldNames.validateTileName('pricingCard')).toEqual({ ok: true, name: 'pricingCard' });
    expect(ScaffoldNames.validateTileName('hero2')).toEqual({ ok: true, name: 'hero2' });

    expect(ScaffoldNames.validateTileName('').ok).toBe(false);
    expect(ScaffoldNames.validateTileName('PricingCard').ok).toBe(false);
    expect(ScaffoldNames.validateTileName('pricing-card').ok).toBe(false);
    expect(ScaffoldNames.validateTileName('1hero').ok).toBe(false);
    expect(ScaffoldNames.validateTileName('hero_card').ok).toBe(false);
  });

  it('validates scoped and unscoped npm package names via PACKAGE_NAME_RE', () => {
    expect(PACKAGE_NAME_RE.source).toBe('^(@[a-z0-9][a-z0-9-]{0,63}\\/)?[a-z0-9][a-z0-9._-]{0,63}$');
    expect(ScaffoldNames.validatePackageName('acme')).toEqual({ ok: true, name: 'acme' });
    expect(ScaffoldNames.validatePackageName('@acme/studio-2')).toEqual({ ok: true, name: '@acme/studio-2' });

    expect(ScaffoldNames.validatePackageName('').ok).toBe(false);
    expect(ScaffoldNames.validatePackageName('../evil').ok).toBe(false);
    expect(ScaffoldNames.validatePackageName('BadCaps').ok).toBe(false);
    expect(ScaffoldNames.validatePackageName('.dot').ok).toBe(false);
    expect(ScaffoldNames.validatePackageName('a..b').ok).toBe(false);
  });

  it('converts casing and formats canonical tile references', () => {
    expect(ScaffoldNames.toPascalCase('pricingCard')).toBe('PricingCard');
    expect(ScaffoldNames.toPascalCase('hero')).toBe('Hero');
    expect(ScaffoldNames.toKebabCase('pricingCard')).toBe('pricing-card');
    expect(ScaffoldNames.toKebabCase('postList')).toBe('post-list');
    expect(ScaffoldNames.formatTileReference({ pkg: '@acme/shop', type: 'component', name: 'pricingCard', version: '1.2.3' }))
      .toBe('@acme/shop@1.2.3/pricingCard');
    expect(ScaffoldNames.formatTileReference({ pkg: '@mosetta/editor', type: 'prefab', name: 'workbench', version: 'live' }))
      .toBe('@mosetta/editor@live/workbench/prefab');
  });
});

describe('@mosetta/scaffold TileScaffold', () => {
  const tileScaffold = new TileScaffold();

  it('generates UI + settings + styles by default', () => {
    const files = tileScaffold.generate({ name: 'pricingCard' });
    expect([...files.keys()].sort()).toEqual([
      'tiles/pricingCard/pricingCard.component.tsx',
      'tiles/pricingCard/pricingCard.settings.ts',
      'tiles/pricingCard/pricingCard.styles.css',
    ]);

    const component = files.get('tiles/pricingCard/pricingCard.component.tsx')!;
    expect(component).toContain('defineComponentSide');
    expect(component).toContain('useSettings');
    expect(component).toContain('import \'./pricingCard.styles.css\'');
    expect(component).toContain('className="pricing-card"');

    const settings = files.get('tiles/pricingCard/pricingCard.settings.ts')!;
    expect(settings).toContain('import { bindable, settingsOf, z } from \'@mosetta/settings\';');
    expect(settings).toContain('export interface IPricingCardSettings');
    expect(settings).toContain('settingsOf<IPricingCardSettings>()');

    const css = files.get('tiles/pricingCard/pricingCard.styles.css')!;
    expect(css).toContain('.pricing-card {');
  });

  it('supports UI-only without settings or styles', () => {
    const files = tileScaffold.generate({
      name: 'badge',
      ui: true,
      settings: false,
      styles: false,
    });
    expect([...files.keys()]).toEqual(['tiles/badge/badge.component.tsx']);
    const component = files.get('tiles/badge/badge.component.tsx')!;
    expect(component).not.toContain('useSettings');
    expect(component).not.toContain('.styles.css');
    expect(component).toContain('defineComponentSide<Record<string, never>>');
  });

  it('generates full-stack tile with server action, SQLite migration, and Zod schema', () => {
    const files = tileScaffold.generate({
      name: 'voteBox',
      ui: true,
      settings: true,
      server: true,
      styles: true,
      description: 'Collects visitor votes',
    });

    expect([...files.keys()].sort()).toEqual([
      'tiles/voteBox/voteBox.component.tsx',
      'tiles/voteBox/voteBox.server.ts',
      'tiles/voteBox/voteBox.settings.ts',
      'tiles/voteBox/voteBox.styles.css',
      'tiles/voteBox/voteBoxCommon.ts',
    ]);

    const common = files.get('tiles/voteBox/voteBoxCommon.ts')!;
    expect(common).toContain('ServerActionToken');
    expect(common).toContain('@mosetta/server-action/core');
    expect(common).toContain('actionName: \'run\'');

    const server = files.get('tiles/voteBox/voteBox.server.ts')!;
    expect(server).toContain('DATABASE_TOKEN');
    expect(server).toContain('defineServerSide');
    expect(server).toContain('DiInject');
    expect(server).toContain('DiServerAction');
    expect(server).toContain('ServerAction');
    expect(server).toContain('createSchema({ builder }');
    expect(server).toContain('this.database.migrate');
    expect(server).toContain('this.database');
    expect(server).toContain('.prepare(');
    expect(server).not.toContain('cloudflare:');

    const component = files.get('tiles/voteBox/voteBox.component.tsx')!;
    expect(component).toContain('import { useServerAction } from \'@mosetta/react/server-action\';');
    expect(component).toContain('voteBoxActionToken');
  });

  it('adds a starter test on @mosetta/testing only when asked, shaped by the facets it has', () => {
    const full = tileScaffold.generate({ name: 'voteBox', server: true, withTest: true });
    expect([...full.keys()]).toContain('tests/voteBox.test.ts');
    const test = full.get('tests/voteBox.test.ts')!;
    expect(test).toContain('from \'@mosetta/testing\'');
    expect(test).toContain('import voteBoxTile from \'../tiles/voteBox/voteBox.component\';');
    expect(test).toContain('import voteBoxServer from \'../tiles/voteBox/voteBox.server\';');
    expect(test).toContain('import { voteBoxActionToken } from \'../tiles/voteBox/voteBoxCommon\';');
    expect(test).toContain('renderTile(voteBoxTile, {');
    expect(test).toContain('createActionTestEnv(voteBoxServer)');
    expect(test).toContain('toBe("Vote box")');

    const bare = tileScaffold.generate({ name: 'badge', server: true, settings: false, withTest: true }).get('tests/badge.test.ts')!;
    expect(bare).toContain('renderTile(badgeTile, {');
    expect(bare).not.toContain('__title');

    const clientOnly = tileScaffold.generate({ name: 'note', withTest: true }).get('tests/note.test.ts')!;
    expect(clientOnly).toContain('import { renderTile } from \'@mosetta/testing\';');
    expect(clientOnly).not.toContain('createActionTestEnv');

    const serverOnly = tileScaffold.generate({ name: 'auditLog', ui: false, settings: false, server: true, styles: false, withTest: true });
    expect([...serverOnly.keys()].sort()).toEqual([
      'tests/auditLog.test.ts',
      'tiles/auditLog/auditLog.server.ts',
      'tiles/auditLog/auditLogCommon.ts',
    ]);
    expect(serverOnly.get('tests/auditLog.test.ts')).not.toContain('renderTile');
  });

  it('supports server-only tiles and registers exports in package.json', () => {
    const files = tileScaffold.generate({
      name: 'auditLog',
      ui: false,
      settings: false,
      server: true,
      styles: false,
    });
    expect([...files.keys()].sort()).toEqual([
      'tiles/auditLog/auditLog.server.ts',
      'tiles/auditLog/auditLogCommon.ts',
    ]);

    const regUi = TileScaffold.registerPackageExport(
      JSON.stringify({ name: '@acme/app', version: '0.1.0', exports: { './home': './tiles/home/home.component.tsx' } }),
      { name: 'pricingCard', ui: true, server: true },
    );
    expect(regUi.updated).toBe(true);
    expect(JSON.parse(regUi.text).exports['./pricingCard']).toBe('./tiles/pricingCard/pricingCard.component.tsx');

    const regServer = TileScaffold.registerPackageExport(regUi.text, { name: 'auditLog', ui: false, server: true });
    expect(regServer.updated).toBe(true);
    expect(JSON.parse(regServer.text).exports['./auditLog']).toBe('./tiles/auditLog/auditLog.server.ts');

    const regWild = TileScaffold.registerPackageExport(
      JSON.stringify({ name: '@acme/app', exports: { './*': './tiles/*/*.component.tsx' } }),
      { name: 'pricingCard', ui: true },
    );
    expect(regWild.updated).toBe(false);

    // Wildcard suffix mismatch: component-only wildcard does NOT cover a server-only tile
    const regWildServerMiss = TileScaffold.registerPackageExport(
      JSON.stringify({ name: '@acme/app', exports: { './*': './tiles/*/*.component.tsx' } }),
      { name: 'apiOnly', ui: false, server: true },
    );
    expect(regWildServerMiss.updated).toBe(true);
    expect(JSON.parse(regWildServerMiss.text).exports['./apiOnly']).toBe('./tiles/apiOnly/apiOnly.server.ts');

    // Wildcard index pattern mismatch: ./tiles/*/index.component.tsx does NOT cover ./tiles/<name>/<name>.component.tsx
    const regWildIndexMiss = TileScaffold.registerPackageExport(
      JSON.stringify({ name: '@acme/app', exports: { './*': './tiles/*/index.component.tsx' } }),
      { name: 'hero', ui: true },
    );
    expect(regWildIndexMiss.updated).toBe(true);
    expect(JSON.parse(regWildIndexMiss.text).exports['./hero']).toBe('./tiles/hero/hero.component.tsx');

    // Conditional wildcard object covering both component and server facets
    const condPkg = JSON.stringify({
      name: '@acme/app',
      exports: {
        './*': {
          'mosetta:component': './tiles/*/*.component.tsx',
          'mosetta:server': './tiles/*/*.server.ts',
        },
      },
    });
    expect(TileScaffold.registerPackageExport(condPkg, { name: 'apiOnly', ui: false, server: true }).updated).toBe(false);
    expect(TileScaffold.registerPackageExport(condPkg, { name: 'voteBox', ui: true, server: true }).updated).toBe(false);

    // Conditional wildcard object without mosetta:server does NOT cover server-only tile
    const compOnlyCondPkg = JSON.stringify({
      name: '@acme/app',
      exports: {
        './*': {
          'mosetta:component': './tiles/*/*.component.tsx',
        },
      },
    });
    const regCondMiss = TileScaffold.registerPackageExport(compOnlyCondPkg, { name: 'apiOnly', ui: false, server: true });
    expect(regCondMiss.updated).toBe(true);
    expect(JSON.parse(regCondMiss.text).exports['./apiOnly']).toBe('./tiles/apiOnly/apiOnly.server.ts');
  });

  it('rejects invalid names or empty facet selection', () => {
    expect(() => tileScaffold.generate({ name: 'Bad-Name' })).toThrow(/Invalid tile name/);
    expect(() => tileScaffold.generate({ name: 'emptyTile', ui: false, server: false })).toThrow(/at least one/);
  });
});

describe('@mosetta/scaffold WorkbenchScaffold', () => {
  const workbenchScaffold = new WorkbenchScaffold();

  it('builds the workbench page document and metadata matching the editor contract', () => {
    const doc = workbenchScaffold.buildPageDocument('0.0.89');
    expect(doc.id).toBe('workbench');
    expect(doc.reference).toBe('@mosetta/editor@0.0.89/page');
    expect(doc.pattern).toBe('/workbench/{...rest}');
    expect(doc.fallback).toBe('@mosetta/editor@0.0.89/hostFallback');

    const shared = (doc.settings as any).versions.shared;
    expect(Object.keys(shared)).toEqual([
      'react',
      'react-dom',
      'scheduler',
      '@mosetta/di',
      '@mosetta/runtime',
    ]);

    const children = doc.children as any[];
    expect(children[0].reference).toBe('@mosetta/editor@live/workbench/prefab');
    expect(children[0].children[0].reference).toBe('@mosetta/editor@0.0.89/workbenchHome');

    expect(workbenchScaffold.buildPageMeta()).toEqual({
      scopeId: 'common',
      accessVersion: 1,
      locked: true,
      live: 1,
      versions: { 1: 'published' },
    });
  });

  it('uses the same default protected declaration for generated content', () => {
    const declaration = workbenchScaffold.buildPageDeclaration('0.0.1');
    expect(declaration).toMatchObject({
      kind: 'pages',
      name: 'workbench',
      locked: true,
      document: { reference: '@mosetta/editor@0.0.1/page', pattern: '/workbench/{...rest}' },
    });
    const files = workbenchScaffold.generate();
    expect(JSON.parse(files.get('pages/workbench/versions/1.json')!)).toEqual(declaration.document);
    expect(JSON.parse(files.get('pages/workbench/page.json')!)).toMatchObject({ locked: declaration.locked });
  });

  it('scaffolds pages/workbench files and extracts editor version from catalog entries', () => {
    const files = workbenchScaffold.generate({ editorVersion: '0.0.89', locked: false });
    expect([...files.keys()].sort()).toEqual([
      'pages/workbench/page.json',
      'pages/workbench/versions/1.json',
    ]);
    const meta = JSON.parse(files.get('pages/workbench/page.json')!);
    expect(meta.locked).toBe(false);
    const doc = JSON.parse(files.get('pages/workbench/versions/1.json')!);
    expect(doc.reference).toBe('@mosetta/editor@0.0.89/page');

    expect(WorkbenchScaffold.editorVersionFromCatalog([
      { id: '@acme/app@0.0.1/main/component' },
      { id: '@mosetta/editor@0.0.89/page/component' },
    ])).toBe('0.0.89');
    expect(WorkbenchScaffold.editorVersionFromCatalog([{ id: '@acme/app@0.0.1/main/component' }])).toBeNull();
  });
});

describe('@mosetta/scaffold ProjectScaffold', () => {
  const projectScaffold = new ProjectScaffold();

  it.each(PROJECT_TEMPLATES)('generates valid package-native manifests, root tiles, AGENTS.md, and pages for "%s"', (template) => {
    const files = projectScaffold.generate({ name: '@acme/web', template, version: '0.0.1' });

    expect(files.has('mosetta.json')).toBe(false);

    const pkg = JSON.parse(files.get('package.json')!);
    expect(pkg.name).toBe('@acme/web');
    expect(pkg.type).toBe('module');
    expect(pkg.exports['./main']).toBe('./tiles/main/main.component.tsx');
    expect(pkg.mosetta).toEqual({ title: '@acme/web' });
    expect(pkg.scripts.dev).toBe('mosetta dev');
    expect(pkg.scripts.build).toBe('mosetta build');
    expect(pkg.scripts.test).toBe('vitest run');
    expect(pkg.scripts.push).toBe('mosetta push');
    expect(pkg.scripts['push:draft']).toBe('mosetta push --draft');
    expect(pkg.devDependencies['@mosetta/editor']).toBeUndefined();
    expect(pkg.devDependencies['@mosetta/cli']).toBeDefined();
    expect(pkg.devDependencies['@mosetta/testing']).toBeDefined();
    expect(pkg.devDependencies.vitest).toBeDefined();
    expect(files.has('pages/workbench/page.json')).toBe(false);
    // pnpm reads its settings from the workspace file, never from package.json (ignored since pnpm 11)
    expect(pkg.pnpm).toBeUndefined();
    const workspace = files.get('pnpm-workspace.yaml')!;
    expect(workspace).toContain('packages:');
    expect(workspace).toContain('onlyBuiltDependencies:\n  - esbuild');
    expect(workspace).toContain('allowBuilds:\n  esbuild: true');

    expect(files.get('vitest.config.ts')).toContain('vitest/config');
    const testFiles = [...files.keys()].filter((p) => p.startsWith('tests/') && p.endsWith('.test.ts'));
    expect(testFiles.length).toBeGreaterThanOrEqual(1);
    for (const testFile of testFiles) {
      expect(files.get(testFile)).toContain('@mosetta/testing');
    }

    const tsconfig = JSON.parse(files.get('tsconfig.json')!);
    expect(tsconfig.compilerOptions.experimentalDecorators).toBe(true);
    expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.include).toContain('tests/**/*.ts');

    const configJson = JSON.parse(files.get('config.json')!);
    expect(configJson).toEqual({ namespace: '@acme/web' });

    expect(files.get('.gitignore')).toContain('.mosetta/');
    const readme = files.get('README.md')!;
    expect(readme).toContain('# @acme/web');
    expect(readme).toContain(`\`${template}\``);
    expect(readme).toContain('pnpm install');
    expect(readme).toContain('pnpm dev');
    expect(readme).toContain('offline palette sandbox');
    expect(readme).toContain('npx mosetta dev --open');
    expect(readme).toContain('npx mosetta link');
    expect(readme).toContain('npx mosetta add tile');
    expect(readme).toContain('import { z } from \'@mosetta/settings\'');
    expect(readme).toContain('pnpm test');
    expect(readme).not.toContain('/workbench/palettes');
    expect(readme).not.toContain('+ New tile');
    expect(readme).toContain('npx mosetta secret put API_KEY --local');
    expect(readme).toContain('.mosetta/secrets.json');
    expect(readme).toContain('npx mosetta login');
    expect(readme).toContain('--cabinet');
    expect(readme).toContain('npx mosetta site create');
    expect(readme).toContain('npx mosetta build && npx mosetta push --draft');
    expect(readme).toContain('npx mosetta push');
    expect(readme).toContain('npx mosetta content push --publish');
    expect(readme).toContain('npx mosetta version patch');
    expect(readme).toContain('npx mosetta doctor');

    const agentsMd = files.get('AGENTS.md')!;
    expect(agentsMd).toContain('mosetta add tile');
    expect(agentsMd).toContain('never from `zod`');
    expect(agentsMd).not.toContain('workerd');
    expect(agentsMd).not.toContain('mosetta.json');
    expect(agentsMd).toContain('.mosetta/publish.json');
    expect(agentsMd).toContain('@mosetta/isolate');
    expect(agentsMd).toContain('mosetta login');
    expect(agentsMd).toContain('--cabinet');
    expect(agentsMd).toContain('mosetta site create');
    expect(agentsMd).toContain('mosetta secret put');
    expect(agentsMd).toContain('mosetta version patch');
    expect(agentsMd).toContain('mosetta doctor');

    expect(files.get('tiles/main/main.component.tsx')).toContain('defineRootComponentSide(defaultReactRoot)');
    expect(files.get('tiles/main/main.script.tsx')).toContain('void startAndMount()');

    // Every JSON page file parses cleanly and references canonical package-native tiles
    const pageMetaPaths = [...files.keys()].filter((p) => p.endsWith('/page.json'));
    expect(pageMetaPaths.length).toBeGreaterThanOrEqual(1);
    for (const metaPath of pageMetaPaths) {
      const meta = JSON.parse(files.get(metaPath)!);
      expect(meta.live).toBe(1);
      expect(meta.versions['1']).toBe('published');

      const docPath = metaPath.replace(/\/page\.json$/, '/versions/1.json');
      const doc = JSON.parse(files.get(docPath)!);
      expect(doc.ssr).toBe(true);
      expect(doc.reference).toBe('@acme/web@0.0.1/main');
      for (const child of doc.children) {
        const match = /^@acme\/web@0\.0\.1\/([a-z][A-Za-z0-9]*)$/.exec(child.reference);
        expect(match).not.toBeNull();
        const tileName = match![1];
        expect(files.has(`tiles/${tileName}/${tileName}.component.tsx`)).toBe(true);
        expect(pkg.exports[`./${tileName}`]).toBe(`./tiles/${tileName}/${tileName}.component.tsx`);
      }
    }
  });

  it('includes template-specific pages and server tiles', () => {
    const starter = projectScaffold.generate({ name: 'demo', template: 'starter' });
    expect(starter.has('tiles/hero/hero.component.tsx')).toBe(true);
    expect(starter.has('tiles/hero/hero.editor.tsx')).toBe(true);
    expect(starter.has('tiles/counter/counter.server.ts')).toBe(true);
    expect(starter.has('pages/home/versions/1.json')).toBe(true);
    expect(starter.has('pages/workbench/page.json')).toBe(false);

    const blank = projectScaffold.generate({ name: 'demo', template: 'blank' });
    expect(blank.has('tiles/welcome/welcome.component.tsx')).toBe(true);
    expect(blank.has('tiles/counter/counter.server.ts')).toBe(false);

    const blog = projectScaffold.generate({ name: 'demo', template: 'blog' });
    expect(blog.has('tiles/postHeader/postHeader.component.tsx')).toBe(true);
    expect(blog.has('tiles/postList/postList.server.ts')).toBe(true);
    expect(blog.has('pages/home/versions/1.json')).toBe(true);
    expect(blog.has('pages/post/versions/1.json')).toBe(true);
    const postDoc = JSON.parse(blog.get('pages/post/versions/1.json')!);
    expect(postDoc.pattern).toBe('/post/{slug}');
  });
});

describe('@mosetta/scaffold ScaffoldWriter', () => {
  const writer = new ScaffoldWriter();

  it('writes files atomically and refuses conflicts before writing any file', () => {
    const dir = makeTempDir();
    const initial = new Map<string, string>([
      ['a/first.txt', 'original'],
    ]);
    const firstResult = writer.write(dir, initial);
    expect(firstResult.created).toEqual(['a/first.txt']);
    expect(firstResult.skipped).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'a/first.txt'), 'utf8')).toBe('original');

    const batchWithConflict = new Map<string, string>([
      ['b/new.txt', 'should-not-be-written'],
      ['a/first.txt', 'overwritten'],
    ]);

    let caught: unknown;
    try {
      writer.write(dir, batchWithConflict);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ScaffoldConflictError);
    expect((caught as ScaffoldConflictError).code).toBe('ALREADY_EXISTS');
    expect((caught as ScaffoldConflictError).existing).toEqual(['a/first.txt']);
    // Atomicity: neither the new file nor the conflicting file was touched
    expect(fs.existsSync(path.join(dir, 'b/new.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'a/first.txt'), 'utf8')).toBe('original');
  });

  it('overwrites existing files when overwrite: true is passed', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a/file.txt'), 'old', 'utf8');

    const result = writer.write(
      dir,
      new Map([['a/file.txt', 'new'], ['c/added.txt', 'ok']]),
      { overwrite: true },
    );
    expect(result.created).toEqual(['a/file.txt', 'c/added.txt']);
    expect(fs.readFileSync(path.join(dir, 'a/file.txt'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(dir, 'c/added.txt'), 'utf8')).toBe('ok');
  });

  it('rejects path traversal, absolute paths, and NUL bytes', () => {
    const dir = makeTempDir();
    expect(() => writer.write(dir, new Map([['../escape.txt', 'bad']]))).toThrow(/traversal/i);
    expect(() => writer.write(dir, new Map([['sub/../../escape.txt', 'bad']]))).toThrow(/traversal/i);
    expect(() => writer.write(dir, new Map([['/etc/passwd', 'bad']]))).toThrow(/absolute/i);
    expect(() => writer.write(dir, new Map([['bad\0name.txt', 'bad']]))).toThrow(/NUL/);
  });
});
