import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BRAND_NAME_RE,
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

  it('validates brand names against BRAND_NAME_RE', () => {
    expect(BRAND_NAME_RE.source).toBe('^[a-z][a-z0-9-]{1,47}$');
    expect(ScaffoldNames.validateBrandName('acme')).toEqual({ ok: true, brand: 'acme' });
    expect(ScaffoldNames.validateBrandName('acme-studio-2')).toEqual({ ok: true, brand: 'acme-studio-2' });

    expect(ScaffoldNames.validateBrandName('').ok).toBe(false);
    expect(ScaffoldNames.validateBrandName('a').ok).toBe(false);
    expect(ScaffoldNames.validateBrandName('Acme').ok).toBe(false);
    expect(ScaffoldNames.validateBrandName('1acme').ok).toBe(false);
    expect(ScaffoldNames.validateBrandName('acme_studio').ok).toBe(false);
    expect(ScaffoldNames.validateBrandName(`a${'b'.repeat(48)}`).ok).toBe(false);
  });

  it('converts casing and formats canonical tile references', () => {
    expect(ScaffoldNames.toPascalCase('pricingCard')).toBe('PricingCard');
    expect(ScaffoldNames.toPascalCase('hero')).toBe('Hero');
    expect(ScaffoldNames.toKebabCase('pricingCard')).toBe('pricing-card');
    expect(ScaffoldNames.toKebabCase('postList')).toBe('post-list');
    expect(ScaffoldNames.formatTileReference({ brand: 'acme', type: 'component', name: 'pricingCard', version: '1.2.3' }))
      .toBe('_ns_acme_t_component_n_pricingCard_v_1_2_3');
    expect(ScaffoldNames.formatTileReference({ brand: 'mosetta-editor', type: 'prefab', name: 'workbench', version: 'live' }))
      .toBe('_ns_mosetta-editor_t_prefab_n_workbench_v_live');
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

  it('supports server-only tiles', () => {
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
  });

  it('rejects invalid names, invalid brand, or empty facet selection', () => {
    expect(() => tileScaffold.generate({ name: 'Bad-Name' })).toThrow(/Invalid tile name/);
    expect(() => tileScaffold.generate({ name: 'goodName', brand: 'BAD' })).toThrow(/Invalid brand name/);
    expect(() => tileScaffold.generate({ name: 'emptyTile', ui: false, server: false })).toThrow(/at least one/);
  });
});

describe('@mosetta/scaffold WorkbenchScaffold', () => {
  const workbenchScaffold = new WorkbenchScaffold();

  it('builds the workbench page document and metadata matching the editor contract', () => {
    const doc = workbenchScaffold.buildPageDocument('0.0.89');
    expect(doc.id).toBe('workbench');
    expect(doc.reference).toBe('_ns_mosetta-editor_t_component_n_page_v_0_0_89');
    expect(doc.pattern).toBe('/workbench/{...rest}');
    expect(doc.fallback).toBe('_ns_mosetta-editor_t_component_n_hostFallback_v_0_0_89');

    const shared = (doc.settings as any).versions.shared;
    expect(Object.keys(shared)).toEqual([
      'react',
      'react-dom',
      'scheduler',
      '@mosetta/di',
      '@mosetta/runtime',
    ]);

    const children = doc.children as any[];
    expect(children[0].reference).toBe('_ns_mosetta-editor_t_prefab_n_workbench_v_live');
    expect(children[0].children[0].reference).toBe('_ns_mosetta-editor_t_component_n_workbenchHome_v_0_0_89');

    expect(workbenchScaffold.buildPageMeta()).toEqual({
      scopeId: 'common',
      accessVersion: 1,
      locked: true,
      live: 1,
      versions: { 1: 'published' },
    });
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
    expect(doc.reference).toBe('_ns_mosetta-editor_t_component_n_page_v_0_0_89');

    expect(WorkbenchScaffold.editorVersionFromCatalog([
      { id: '_ns_acme_t_component_n_main_v_0_0_1' },
      { id: '_ns_mosetta-editor_t_component_n_page_v_0_0_89' },
    ])).toBe('0.0.89');
    expect(WorkbenchScaffold.editorVersionFromCatalog([{ id: '_ns_acme_t_component_n_main_v_0_0_1' }])).toBeNull();
  });
});

describe('@mosetta/scaffold ProjectScaffold', () => {
  const projectScaffold = new ProjectScaffold();

  it.each(PROJECT_TEMPLATES)('generates valid manifests, root tiles, AGENTS.md, and pages for "%s"', (template) => {
    const files = projectScaffold.generate({ name: 'acme-web', brand: 'acme-web', template, version: '0.0.1' });

    const pkg = JSON.parse(files.get('package.json')!);
    expect(pkg.type).toBe('module');
    expect(pkg.scripts.dev).toBe('mosetta dev');
    expect(pkg.scripts.build).toBe('mosetta build');
    expect(pkg.scripts.push).toBe('mosetta push');
    expect(pkg.scripts['push:draft']).toBe('mosetta push --draft');
    expect(pkg.devDependencies['@mosetta/editor']).toBeDefined();

    const tsconfig = JSON.parse(files.get('tsconfig.json')!);
    expect(tsconfig.compilerOptions.experimentalDecorators).toBe(true);
    expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
    expect(tsconfig.compilerOptions.strict).toBe(true);

    const mosettaJson = JSON.parse(files.get('mosetta.json')!);
    expect(mosettaJson.id).toMatch(/^pal_[0-9a-f]{32}$/);
    expect(mosettaJson).toEqual({
      id: mosettaJson.id,
      type: 'library',
      brand: 'acme-web',
      devLibraries: ['@mosetta/editor'],
    });

    const configJson = JSON.parse(files.get('config.json')!);
    expect(configJson).toEqual({ namespace: 'acme-web' });

    expect(files.get('.gitignore')).toContain('.mosetta/');
    const readme = files.get('README.md')!;
    expect(readme).toContain('# acme-web');
    expect(readme).toContain(`\`${template}\``);
    expect(readme).toContain('pnpm install');
    expect(readme).toContain('pnpm dev');
    expect(readme).toContain('/workbench');
    expect(readme).toContain('npx mosetta dev --open');
    expect(readme).toContain('npx mosetta add tile');
    expect(readme).toContain('/workbench/palettes');
    expect(readme).toContain('+ New tile');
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
    expect(agentsMd).not.toContain('workerd');
    expect(agentsMd).toContain('supabase/edge-runtime');
    expect(agentsMd).toContain('mosetta login');
    expect(agentsMd).toContain('--cabinet');
    expect(agentsMd).toContain('mosetta site create');
    expect(agentsMd).toContain('mosetta secret put');
    expect(agentsMd).toContain('mosetta version patch');
    expect(agentsMd).toContain('mosetta doctor');

    expect(files.get('tiles/main/main.component.tsx')).toContain('defineRootComponentSide(defaultReactRoot)');
    expect(files.get('tiles/main/main.script.tsx')).toContain('void startAndMount()');

    // Every JSON page file parses cleanly and references matching tiles of the project brand
    const pageMetaPaths = [...files.keys()].filter((p) => p.endsWith('/page.json'));
    expect(pageMetaPaths.length).toBeGreaterThanOrEqual(1);
    for (const metaPath of pageMetaPaths) {
      const meta = JSON.parse(files.get(metaPath)!);
      expect(meta.live).toBe(1);
      expect(meta.versions['1']).toBe('published');

      const docPath = metaPath.replace(/\/page\.json$/, '/versions/1.json');
      const doc = JSON.parse(files.get(docPath)!);
      expect(doc.ssr).toBe(true);
      expect(doc.reference).toBe('_ns_acme-web_t_component_n_main_v_0_0_1');
      for (const child of doc.children) {
        const match = /^_ns_acme-web_t_component_n_([a-z][A-Za-z0-9]*)_v_0_0_1$/.exec(child.reference);
        expect(match).not.toBeNull();
        const tileName = match![1];
        expect(files.has(`tiles/${tileName}/${tileName}.component.tsx`)).toBe(true);
      }
    }
  });

  it('includes template-specific pages and server tiles', () => {
    const starter = projectScaffold.generate({ name: 'demo', template: 'starter' });
    expect(starter.has('tiles/hero/hero.component.tsx')).toBe(true);
    expect(starter.has('tiles/counter/counter.server.ts')).toBe(true);
    expect(starter.has('pages/home/versions/1.json')).toBe(true);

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
