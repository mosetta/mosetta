import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '@mosetta/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CiScaffold,
  ProjectScaffold,
  ScaffoldConflictError,
  ScaffoldError,
  ScaffoldNames,
  ScaffoldPathError,
  ScaffoldValidationError,
  ScaffoldWriter,
  TileScaffold,
  WorkbenchScaffold,
} from '../src/scaffold';
import type { IScaffoldFileSystem } from '../src/scaffold';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-scaffold-oop-'));
  tempDirs.push(dir);
  return dir;
}

function captureError(action: () => unknown): unknown {
  try {
    action();
    return undefined;
  } catch (caught) {
    return caught;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@mosetta/scaffold error hierarchy', () => {
  it('constructs ScaffoldConflictError as an AppError subclass with conflict metadata', () => {
    const error = new ScaffoldConflictError(['a/one.ts', 'b/two.ts']);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(ScaffoldError);
    expect(AppError.isAnyAppError(error)).toBe(true);
    expect(AppError.isAppError<ScaffoldConflictError>(error, 'SCAFFOLD_CONFLICT')).toBe(true);
    expect(error.name).toBe('ScaffoldConflictError');
    expect(error.code).toBe('ALREADY_EXISTS');
    expect(error.status).toBe(409);
    expect(error.exposure).toBe('public');
    expect(error.existing).toEqual(['a/one.ts', 'b/two.ts']);
    expect(error.message).toBe('Refusing to overwrite existing scaffold files: a/one.ts, b/two.ts');
  });

  it('constructs ScaffoldValidationError as an AppError subclass with 400 public metadata', () => {
    const error = new ScaffoldValidationError('Invalid brand', 'brand');
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(ScaffoldError);
    expect(AppError.isAppError<ScaffoldValidationError>(error, 'SCAFFOLD_VALIDATION')).toBe(true);
    expect(error.name).toBe('ScaffoldValidationError');
    expect(error.status).toBe(400);
    expect(error.exposure).toBe('public');
    expect(error.field).toBe('brand');
    expect(error.details).toEqual({ field: 'brand' });
  });

  it('constructs ScaffoldPathError as an AppError subclass with 400 public metadata', () => {
    const error = new ScaffoldPathError('Bad path', '../escape.ts');
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(ScaffoldError);
    expect(AppError.isAppError<ScaffoldPathError>(error, 'SCAFFOLD_INVALID_PATH')).toBe(true);
    expect(error.name).toBe('ScaffoldPathError');
    expect(error.status).toBe(400);
    expect(error.exposure).toBe('public');
    expect(error.targetPath).toBe('../escape.ts');
    expect(error.details).toEqual({ path: '../escape.ts' });
  });
});

describe('ScaffoldNames', () => {
  it('validates names, normalizes casing/versions, and formats canonical tile references', () => {
    expect(ScaffoldNames.validateTileName('priceCard')).toEqual({ ok: true, name: 'priceCard' });
    expect(ScaffoldNames.validateTileName('bad-name').ok).toBe(false);
    expect(ScaffoldNames.validateBrandName('acme-corp')).toEqual({ ok: true, brand: 'acme-corp' });
    expect(ScaffoldNames.validateBrandName('X').ok).toBe(false);
    expect(ScaffoldNames.toPascalCase('price_card-box')).toBe('PriceCardBox');
    expect(ScaffoldNames.toKebabCase('XMLParser')).toBe('xml-parser');
    expect(ScaffoldNames.normalizeVersion('1.2.3')).toBe('1_2_3');
    expect(ScaffoldNames.formatTileReference({
      brand: 'acme',
      type: 'server',
      name: 'counter',
    })).toBe('_ns_acme_t_server_n_counter_v_0_0_1');
    expect(ScaffoldNames.formatTileReference({
      brand: 'acme',
      type: 'component',
      name: 'hero',
      version: '2.4.0',
    })).toBe('_ns_acme_t_component_n_hero_v_2_4_0');
  });
});

describe('ScaffoldWriter', () => {
  it('rejects empty rootDir and rootDir containing NUL bytes with ScaffoldPathError', () => {
    const writer = new ScaffoldWriter();
    const emptyErr = captureError(() => writer.write('', new Map([['a.txt', 'ok']])));
    const nulErr = captureError(() => writer.write('/tmp/bad\0dir', new Map([['a.txt', 'ok']])));
    expect(AppError.isAppError<ScaffoldPathError>(emptyErr, 'SCAFFOLD_INVALID_PATH')).toBe(true);
    expect(AppError.isAppError<ScaffoldPathError>(nulErr, 'SCAFFOLD_INVALID_PATH')).toBe(true);
  });

  it('rejects empty paths, NUL bytes, backslashes, absolute/drive paths, and traversal with ScaffoldPathError', () => {
    const dir = makeTempDir();
    const writer = new ScaffoldWriter();
    const badPaths = [
      '',
      'a\0b.txt',
      'a\\b.txt',
      '/etc/passwd',
      'C:/Windows/win.ini',
      '../escape.txt',
      'a/../b.txt',
      './dot.txt',
      'a//b.txt',
      'a/',
    ];

    for (const rel of badPaths) {
      const caught = captureError(() => writer.write(dir, new Map([[rel, 'x']])));
      expect(AppError.isAppError<ScaffoldPathError>(caught, 'SCAFFOLD_INVALID_PATH')).toBe(true);
    }
  });

  it('detects conflicts atomically and overwrites when requested', () => {
    const dir = makeTempDir();
    const writer = new ScaffoldWriter();
    writer.write(dir, new Map([['one.txt', 'v1']]));

    const conflict = captureError(() => writer.write(dir, new Map([
      ['two.txt', 'v1'],
      ['one.txt', 'v2'],
    ])));
    expect(AppError.isAppError<ScaffoldConflictError>(conflict, 'SCAFFOLD_CONFLICT')).toBe(true);
    expect((conflict as ScaffoldConflictError).existing).toEqual(['one.txt']);
    expect(fs.existsSync(path.join(dir, 'two.txt'))).toBe(false);

    const overwritten = writer.write(dir, new Map([
      ['one.txt', 'v2'],
      ['two.txt', 'v1'],
    ]), { overwrite: true });
    expect(overwritten.created).toEqual(['one.txt', 'two.txt']);
    expect(fs.readFileSync(path.join(dir, 'one.txt'), 'utf8')).toBe('v2');
  });

  it('supports injecting a custom filesystem implementation', () => {
    const written = new Map<string, string>();
    const dirs: string[] = [];
    const memoryFs: IScaffoldFileSystem = {
      existsSync: (target) => written.has(target),
      mkdirSync: (target) => {
        dirs.push(target);
      },
      writeFileSync: (target, content) => {
        written.set(target, content);
      },
    };

    const writer = new ScaffoldWriter(memoryFs);
    const result = writer.write('/virtual/root', new Map([['tiles/card/card.ts', 'export {};\n']]));
    expect(result.created).toEqual(['tiles/card/card.ts']);
    expect(dirs.length).toBe(1);
    expect(written.size).toBe(1);
  });
});

describe('OOP Scaffold classes', () => {
  it('ProjectScaffold validates inputs with ScaffoldValidationError and generates all templates', () => {
    const scaffold = new ProjectScaffold();

    const emptyNameErr = captureError(() => scaffold.generate({ name: '   ' }));
    expect(AppError.isAppError<ScaffoldValidationError>(emptyNameErr, 'SCAFFOLD_VALIDATION')).toBe(true);

    const badBrandErr = captureError(() => scaffold.generate({ name: 'demo', brand: 'INVALID' }));
    expect(AppError.isAppError<ScaffoldValidationError>(badBrandErr, 'SCAFFOLD_VALIDATION')).toBe(true);

    const badTemplateErr = captureError(() => scaffold.generate({ name: 'demo', template: 'nope' as any }));
    expect(AppError.isAppError<ScaffoldValidationError>(badTemplateErr, 'SCAFFOLD_VALIDATION')).toBe(true);

    const badVersionErr = captureError(() => scaffold.generate({ name: 'demo', version: '1.0' }));
    expect(AppError.isAppError<ScaffoldValidationError>(badVersionErr, 'SCAFFOLD_VALIDATION')).toBe(true);

    expect(ProjectScaffold.deriveBrandFromName('@acme/My App!')).toBe('my-app');
    const files = scaffold.generate({
      name: '@acme/demo-blog',
      template: 'blog',
      paletteId: 'pal_custom123',
      ci: 'gitlab',
    });
    expect(JSON.parse(files.get('mosetta.json')!).id).toBe('pal_custom123');
    expect(files.has('.gitlab-ci.yml')).toBe(true);
    expect(files.has('tiles/postList/postList.server.ts')).toBe(true);
  });

  it('TileScaffold throws ScaffoldValidationError on bad options and escapes quotes in descriptions', () => {
    const scaffold = new TileScaffold();
    const badName = captureError(() => scaffold.generate({ name: 'BadTile' }));
    expect(AppError.isAppError<ScaffoldValidationError>(badName, 'SCAFFOLD_VALIDATION')).toBe(true);

    const badBrand = captureError(() => scaffold.generate({ name: 'goodTile', brand: 'A' }));
    expect(AppError.isAppError<ScaffoldValidationError>(badBrand, 'SCAFFOLD_VALIDATION')).toBe(true);

    const noFacets = captureError(() => scaffold.generate({ name: 'goodTile', ui: false, server: false }));
    expect(AppError.isAppError<ScaffoldValidationError>(noFacets, 'SCAFFOLD_VALIDATION')).toBe(true);

    const files = scaffold.generate({
      name: 'quoteBox',
      server: true,
      description: 'Author\'s quote box',
    });
    expect(files.get('tiles/quoteBox/quoteBox.settings.ts')).toContain('Author\\\'s quote box');
    expect(files.get('tiles/quoteBox/quoteBox.server.ts')).toContain('Author\\\'s quote box');
  });

  it('WorkbenchScaffold generates workbench page files and parses catalog versions', () => {
    const scaffold = new WorkbenchScaffold();
    const files = scaffold.generate({ editorVersion: '1.2.3', locked: true });
    expect(JSON.parse(files.get('pages/workbench/page.json')!).locked).toBe(true);
    expect(JSON.parse(files.get('pages/workbench/versions/1.json')!).reference)
      .toBe('_ns_mosetta-editor_t_component_n_page_v_1_2_3');
    expect(WorkbenchScaffold.editorVersionFromCatalog([
      { id: undefined },
      { id: '_ns_mosetta-editor_t_component_n_page_v_2.3.4' },
    ])).toBe('2.3.4');
  });

  it('CiScaffold validates provider and branch with ScaffoldValidationError', () => {
    const scaffold = new CiScaffold();
    const badProvider = captureError(() => scaffold.generate({ provider: 'jenkins' as any }));
    expect(AppError.isAppError<ScaffoldValidationError>(badProvider, 'SCAFFOLD_VALIDATION')).toBe(true);

    const badBranch = captureError(() => scaffold.generate({ provider: 'github', branch: 'main; rm -rf' }));
    expect(AppError.isAppError<ScaffoldValidationError>(badBranch, 'SCAFFOLD_VALIDATION')).toBe(true);

    const npmGithub = scaffold.generate({ provider: 'github', packageManager: 'npm', branch: 'release' });
    const workflow = npmGithub.files.get('.github/workflows/mosetta.yml')!;
    expect(workflow).toContain('npm ci');
    expect(workflow).toContain('npx mosetta build');
    expect(workflow).toContain('branches: [release]');
  });
});
