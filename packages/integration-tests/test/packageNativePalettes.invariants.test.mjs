import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import {
  DEFAULT_EXCLUDED_DIRS,
  HOST_URL_RE,
  LEGACY_DOCS_SITE,
  LEGACY_MANIFEST_NAME,
  LEGACY_NS_RE,
  HAS_CLOUD,
  HAS_DOCS,
  MOSETTA_CLOUD_ROOT,
  MOSETTA_DOCS_ROOT,
  MOSETTA_ROOT,
  buildPaletteViaCli,
  createTempTracker,
  gitLsFiles,
  readJson,
  readPublicModulesManifest,
  walkRepoFiles,
} from './helpers/packageNativePalettesHarness.mjs';

const execFileAsync = promisify(execFile);

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2',
  '.ttf', '.eot', '.wasm', '.db', '.sqlite', '.tgz', '.zip', '.pdf', '.mp4',
]);

const E2E_SELF_TEST_RE = /^packages\/integration-tests\/test\/(?:helpers\/)?packageNativePalettes(?:[._-]?[A-Za-z0-9]+)*\.(?:test\.)?mjs$/;

const LEGACY_MANIFEST_RE = new RegExp(LEGACY_MANIFEST_NAME.replace('.', '\\.'));

const SYSTEM_PALETTE_PACKAGES = [
  ['mosetta/packages/ui-kit-react/package.json', '@mosetta/ui-kit-react'],
  ['mosetta/packages/blog-kit/package.json', '@mosetta/blog-kit'],
  ['mosetta/packages/i18n-kit/package.json', '@mosetta/i18n-kit'],
  ['mosetta/packages/editor/package.json', '@mosetta/editor'],
  ['mosetta/packages/framework/package.json', '@mosetta/framework'],
  ['mosetta/apps/cabinet/package.json', '@mosetta/cabinet'],
  ['mosetta-cloud/apps/landing/package.json', '@mosetta/landing'],
  ['mosetta-cloud/apps/assistant/package.json', '@mosetta/assistant'],
];

const FORMER_PALETTE_ROOTS = [
  'mosetta/apps/api',
  'mosetta/apps/cabinet',
  'mosetta/apps/docs',
  'mosetta/apps/platform',
  'mosetta/apps/playground',
  'mosetta/packages/blog-kit',
  'mosetta/packages/editor',
  'mosetta/packages/framework',
  'mosetta/packages/i18n-kit',
  'mosetta/packages/ui-kit-react',
  'mosetta/examples/merch-shop/merch-store',
  'mosetta/examples/merch-shop/shop-ui-kit',
  'mosetta/packages/integration-tests/test/fixtures/assistantshop',
  'mosetta/packages/integration-tests/test/fixtures/buildaction',
  'mosetta/packages/integration-tests/test/fixtures/buildconfig',
  'mosetta/packages/integration-tests/test/fixtures/editorapp',
  'mosetta/packages/integration-tests/test/fixtures/hookedapp',
  'mosetta/packages/integration-tests/test/fixtures/renderapp',
  'mosetta/packages/integration-tests/test/fixtures/saframework',
  'mosetta/packages/integration-tests/test/fixtures/sawrite',
  'mosetta/packages/integration-tests/test/fixtures/serverbuild',
  'mosetta/packages/integration-tests/test/fixtures/servicesites/helper',
  'mosetta/packages/integration-tests/test/fixtures/servicesites/shop',
  'mosetta/packages/integration-tests/test/fixtures/typecheck',
  'mosetta/packages/integration-tests/test/fixtures/vpssite',
  'mosetta-cloud/apps/assistant',
  'mosetta-cloud/apps/lab',
  'mosetta-cloud/apps/landing',
];

const WORKSPACE_PALETTE_ROOTS = [
  'mosetta/packages/ui-kit-react',
  'mosetta/packages/blog-kit',
  'mosetta/packages/i18n-kit',
  'mosetta/packages/editor',
  'mosetta/packages/framework',
  'mosetta/apps/api',
  'mosetta/apps/cabinet',
  'mosetta/apps/docs',
  'mosetta/apps/platform',
  'mosetta/apps/playground',
  'mosetta/examples/merch-shop/merch-store',
  'mosetta/examples/merch-shop/shop-ui-kit',
  'mosetta-cloud/apps/assistant',
  'mosetta-cloud/apps/lab',
  'mosetta-cloud/apps/landing',
];

const repositories = [['mosetta', MOSETTA_ROOT], ...(HAS_CLOUD ? [['mosetta-cloud', MOSETTA_CLOUD_ROOT]] : [])];
const belongsToCheckout = rel => !rel.startsWith('mosetta-cloud/') || HAS_CLOUD;

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const FORBIDDEN_PALETTE_KEYS = ['brand', 'libraries', 'devLibraries', 'publish'];
const CANONICAL_REF_RE = /^(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}@(?:live|\d+\.\d+\.\d+)\/[a-zA-Z0-9/_-]+$/;

function resolveWorkspaceRel(rel) {
  return rel.startsWith('mosetta/') ? path.join(MOSETTA_ROOT, rel.slice(8)) : path.join(path.dirname(MOSETTA_ROOT), rel);
}

async function scanTextMatches(repoRoot, pattern, {
  excludeFileNames = new Set(['CHANGELOG.md']),
  skipE2ESelf = true,
} = {}) {
  const hits = [];
  const files = await gitLsFiles(repoRoot, [], { includeUntracked: true });
  for (const relative of files) {
    if (relative.split('/').some(part => DEFAULT_EXCLUDED_DIRS.has(part))) continue;
    if (excludeFileNames.has(path.basename(relative)) || BINARY_EXTENSIONS.has(path.extname(relative).toLowerCase())) continue;
    if (skipE2ESelf && E2E_SELF_TEST_RE.test(relative)) continue;
    const file = path.join(repoRoot, relative);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
    if (pattern.test(fs.readFileSync(file, 'utf8'))) hits.push(relative);
  }
  return hits;
}

function assertNoForbiddenPaletteFields(pkg, label) {
  for (const key of FORBIDDEN_PALETTE_KEYS) {
    expect(pkg[key], `${label}: forbidden root key "${key}"`).toBeUndefined();
    expect(pkg.mosetta?.[key], `${label}: forbidden mosetta.${key}`).toBeUndefined();
  }
  expect(pkg.mosetta?.type, `${label}: forbidden mosetta.type`).toBeUndefined();
  if (typeof pkg.type === 'string') {
    expect(['module', 'commonjs']).toContain(pkg.type);
  }
  expect(typeof pkg.mosetta?.id === 'string' && /^pal_/.test(pkg.mosetta.id), `${label}: forbidden host palette id`).toBe(false);
  expect(typeof pkg.id === 'string' && /^pal_/.test(pkg.id), `${label}: forbidden root host id`).toBe(false);
  expect(HOST_URL_RE.test(JSON.stringify(pkg)), `${label}: host URL found in package.json`).toBe(false);
}

function collectExportTargetStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectExportTargetStrings(v, out);
  }
  return out;
}

function collectBlueprintRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.reference === 'string') out.push(node.reference);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectBlueprintRefs(child, out);
  }
  if (node.root && typeof node.root === 'object') collectBlueprintRefs(node.root, out);
  return out;
}

describe(`Feature 1: Rename ${LEGACY_DOCS_SITE} -> @mosetta/docs`, () => {
  describe('Tier 1: Package manifest, cross-repo zero-stale refs, and sibling name preservation', () => {
    it('renames mosetta/apps/docs/package.json name to @mosetta/docs', () => {
      const pkg = readJson(path.join(MOSETTA_ROOT, 'apps', 'docs', 'package.json'));
      expect(pkg.name).toBe('@mosetta/docs');
    });

    it('declares exports and mosetta in apps/docs/package.json without legacy manifest or forbidden fields', () => {
      const docsDir = path.join(MOSETTA_ROOT, 'apps', 'docs');
      const pkg = readJson(path.join(docsDir, 'package.json'));
      expect(fs.existsSync(path.join(docsDir, LEGACY_MANIFEST_NAME))).toBe(false);
      expect(pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)).toBe(true);
      expect(pkg.mosetta && typeof pkg.mosetta === 'object' && !Array.isArray(pkg.mosetta)).toBe(true);
      assertNoForbiddenPaletteFields(pkg, 'apps/docs/package.json');
    });

    it(`contains zero stale ${LEGACY_DOCS_SITE} references across mosetta/`, async () => {
      const hits = await scanTextMatches(MOSETTA_ROOT, new RegExp(LEGACY_DOCS_SITE.replace('/', '\\/')));
      expect(hits).toEqual([]);
    });

    it.runIf(HAS_CLOUD)(`contains zero stale ${LEGACY_DOCS_SITE} references across mosetta-cloud/`, async () => {
      const hits = await scanTextMatches(MOSETTA_CLOUD_ROOT, new RegExp(LEGACY_DOCS_SITE.replace('/', '\\/')));
      expect(hits).toEqual([]);
    });

    it('preserves all 8 other system palette package names unchanged', () => {
      for (const [relPath, expectedName] of SYSTEM_PALETTE_PACKAGES.filter(([rel]) => belongsToCheckout(rel))) {
        const pkg = readJson(resolveWorkspaceRel(relPath));
        expect(pkg.name, relPath).toBe(expectedName);
      }
    });
  });

  describe('Tier 2: Tooling, docs cross-references, checkPackages rules & docs site build', () => {
    it('satisfies checkPackages constraints for apps/docs/package.json', () => {
      const pkg = readJson(path.join(MOSETTA_ROOT, 'apps', 'docs', 'package.json'));
      expect(pkg.main).toBeUndefined();
      expect(typeof pkg.description === 'string' && pkg.description.trim().length > 0).toBe(true);
      if (pkg.exports && '.' in pkg.exports) {
        expect(typeof pkg.exports['.']).toBe('string');
      }
    });

    it('updates tools/docs/compose.mjs and gather.mjs to use package.json discovery with zero stale refs', () => {
      const composeText = fs.readFileSync(path.join(MOSETTA_ROOT, 'tools', 'docs', 'compose.mjs'), 'utf8');
      const gatherText = fs.readFileSync(path.join(MOSETTA_ROOT, 'tools', 'docs', 'gather.mjs'), 'utf8');
      expect(composeText).not.toContain(LEGACY_DOCS_SITE);
      expect(gatherText).not.toContain(LEGACY_DOCS_SITE);
      expect(LEGACY_MANIFEST_RE.test(gatherText)).toBe(false);
    });

    it.runIf(HAS_CLOUD)(`contains zero stale ${LEGACY_DOCS_SITE} references in mosetta-cloud/tools/`, () => {
      const toolsDir = path.join(MOSETTA_CLOUD_ROOT, 'tools');
      const files = walkRepoFiles(toolsDir, { excludeDirs: DEFAULT_EXCLUDED_DIRS });
      const hits = files
        .filter((f) => !BINARY_EXTENSIONS.has(path.extname(f.name).toLowerCase()))
        .filter((f) => fs.readFileSync(f.absPath, 'utf8').includes(LEGACY_DOCS_SITE))
        .map((f) => f.relPath);
      expect(hits).toEqual([]);
    });

    it.runIf(HAS_DOCS)(`contains zero stale ${LEGACY_DOCS_SITE} references in mosetta-docs core architecture docs`, () => {
      for (const rel of ['docs/llm-context.md', 'docs/architecture.md', 'docs/roadmap.md']) {
        const text = fs.readFileSync(path.join(MOSETTA_DOCS_ROOT, rel), 'utf8');
        expect(text, rel).not.toContain(LEGACY_DOCS_SITE);
      }
    });

    it('builds apps/docs via CLI and emits @mosetta/docs@<ver>/... descriptors with zero stale refs', async () => {
      const docsDir = path.join(MOSETTA_ROOT, 'apps', 'docs');
      const outDir = tracker.makeTempDir('pnp-f1-docs-build-');
      const res = await buildPaletteViaCli({ rootDir: docsDir, outDir });
      expect(res.status, res.stderr).toBe(0);

      const pubCatalog = readPublicModulesManifest(outDir);
      expect(pubCatalog.some((d) => d.id.startsWith('@mosetta/docs@'))).toBe(true);
      expect(JSON.stringify(pubCatalog)).not.toContain(LEGACY_DOCS_SITE);
      expect(LEGACY_NS_RE.test(JSON.stringify(pubCatalog))).toBe(false);
    }, COLD_BUILD_TIMEOUT);
  });
});

describe('Feature 12: Repo-wide invariants across all 28 palettes, kits, apps, examples & fixtures', () => {
  describe('Tier 1: Zero legacy manifests, zero legacy ns tokens, zero host URLs, zero forbidden fields, gitignore hygiene', () => {
    it('has zero legacy manifest files across mosetta/ and mosetta-cloud/', async () => {
      const mosettaHits = walkRepoFiles(MOSETTA_ROOT, { excludeDirs: DEFAULT_EXCLUDED_DIRS })
        .filter((f) => f.name === LEGACY_MANIFEST_NAME)
        .map((f) => `mosetta/${f.relPath}`);
      const cloudHits = !HAS_CLOUD ? [] : walkRepoFiles(MOSETTA_CLOUD_ROOT, { excludeDirs: DEFAULT_EXCLUDED_DIRS })
        .filter((f) => f.name === LEGACY_MANIFEST_NAME)
        .map((f) => `mosetta-cloud/${f.relPath}`);
      expect([...mosettaHits, ...cloudHits]).toEqual([]);
    });

    it('has zero legacy ns templates, regexes, or identifiers across mosetta/ and mosetta-cloud/', async () => {
      const mosettaHits = (await scanTextMatches(MOSETTA_ROOT, LEGACY_NS_RE)).map((p) => `mosetta/${p}`);
      const cloudHits = !HAS_CLOUD ? [] : (await scanTextMatches(MOSETTA_CLOUD_ROOT, LEGACY_NS_RE, { skipE2ESelf: false }))
        .map((p) => `mosetta-cloud/${p}`);
      expect([...mosettaHits, ...cloudHits]).toEqual([]);
    });

    it('has zero host URLs (mosetta.org, mosetta.dev, mosetta.link) in any package.json across both repos', () => {
      const violations = [];
      for (const [label, root] of repositories) {
        const pkgs = walkRepoFiles(root, { excludeDirs: DEFAULT_EXCLUDED_DIRS })
          .filter((f) => f.name === 'package.json');
        for (const pkgFile of pkgs) {
          const text = fs.readFileSync(pkgFile.absPath, 'utf8');
          if (HOST_URL_RE.test(text)) violations.push(`${label}/${pkgFile.relPath}`);
        }
      }
      expect(violations).toEqual([]);
    });

    it('has zero forbidden legacy fields across all 28 palette/app/example/fixture package.json files', () => {
      for (const relRoot of FORMER_PALETTE_ROOTS.filter(belongsToCheckout)) {
        const pkgPath = path.join(resolveWorkspaceRel(relRoot), 'package.json');
        const pkg = readJson(pkgPath);
        assertNoForbiddenPaletteFields(pkg, `${relRoot}/package.json`);
      }
    });

    it('ignores .mosetta in both .gitignore files and tracks zero .mosetta/publish.json files in git', async () => {
      for (const [, root] of repositories) {
        expect(fs.readFileSync(path.join(root, '.gitignore'), 'utf8')).toMatch(/^\.mosetta\/?$/m);
        expect(await gitLsFiles(root, ['.mosetta/publish.json', '**/.mosetta/publish.json'])).toEqual([]);
      }
    });
  });

  describe('Tier 2: Structural validity across all 28 palette roots, blueprints, dependencies & lint gates', () => {
    it('gives all 28 former palette roots valid semver X.Y.Z, mosetta/exports declarations, and string exports["."]', () => {
      expect(FORMER_PALETTE_ROOTS).toHaveLength(28);
      for (const relRoot of FORMER_PALETTE_ROOTS.filter(belongsToCheckout)) {
        const pkg = readJson(path.join(resolveWorkspaceRel(relRoot), 'package.json'));
        expect(SEMVER_RE.test(pkg.version ?? ''), `${relRoot}: non-X.Y.Z version "${pkg.version}"`).toBe(true);
        const hasMosetta = Boolean(pkg.mosetta && typeof pkg.mosetta === 'object' && !Array.isArray(pkg.mosetta));
        const hasExports = Boolean(pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports));
        expect(hasMosetta || hasExports, `${relRoot}: missing package.json#mosetta or #exports`).toBe(true);
        if (pkg.exports && '.' in pkg.exports) {
          expect(typeof pkg.exports['.'], `${relRoot}: exports["."] must be string`).toBe('string');
        }
      }
    });

    it('verifies all declared exports, icon, cover, and telemetryEvents paths exist on disk in workspace palettes', () => {
      for (const relRoot of WORKSPACE_PALETTE_ROOTS.filter(belongsToCheckout)) {
        const absRoot = resolveWorkspaceRel(relRoot);
        const pkg = readJson(path.join(absRoot, 'package.json'));

        for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
          if (subpath.includes('*')) continue;
          for (const relTarget of collectExportTargetStrings(target)) {
            const cleaned = relTarget.replace(/^\.\//, '');
            expect(fs.existsSync(path.join(absRoot, cleaned)), `${relRoot}: missing export target ${relTarget}`).toBe(true);
          }
        }
        for (const key of ['icon', 'cover', 'telemetryEvents']) {
          const val = pkg.mosetta?.[key];
          if (typeof val === 'string') {
            expect(fs.existsSync(path.join(absRoot, val)), `${relRoot}: missing mosetta.${key} -> ${val}`).toBe(true);
          }
        }
      }
    });

    it('connects palette kits via dependencies and excludes legacy manifest from package "files" arrays', () => {
      const checkKitDep = (relRoot, expectedKit) => {
        const pkg = readJson(path.join(resolveWorkspaceRel(relRoot), 'package.json'));
        expect(pkg.dependencies?.[expectedKit], `${relRoot}: missing ${expectedKit} in dependencies`).toBeTruthy();
      };
      checkKitDep('mosetta/apps/playground', '@mosetta/ui-kit-react');
      checkKitDep('mosetta/examples/merch-shop/merch-store', 'shop-ui-kit');

      for (const relRoot of [
        'mosetta/packages/ui-kit-react',
        'mosetta/packages/blog-kit',
        'mosetta/packages/i18n-kit',
        'mosetta/packages/editor',
        'mosetta/packages/framework',
      ]) {
        const pkg = readJson(path.join(resolveWorkspaceRel(relRoot), 'package.json'));
        expect(pkg.files ?? [], `${relRoot}: files[] must not list legacy manifest`).not.toContain(LEGACY_MANIFEST_NAME);
      }
    });

    it('uses canonical <pkg>@<ver>/<tile> or <pkg>@live/<name>/prefab refs with zero legacy ns tokens across all blueprints and prefabs', () => {
      const jsonFiles = [];
      for (const root of repositories.map(([, dir]) => dir)) {
        for (const f of walkRepoFiles(root, { excludeDirs: DEFAULT_EXCLUDED_DIRS, extensions: new Set(['.json']) })) {
          const isContentJson = /(?:^|\/)(?:pages|prefabs)\/[^/]+\/versions\/\d+\.json$/.test(f.relPath)
            || /(?:^|\/)(?:examples|fixtures)\/.+\.json$/.test(f.relPath);
          if (isContentJson && f.name !== 'package.json' && f.name !== 'tsconfig.json') {
            jsonFiles.push(f);
          }
        }
      }

      expect(jsonFiles.length).toBeGreaterThan(0);
      for (const f of jsonFiles) {
        const raw = fs.readFileSync(f.absPath, 'utf8');
        expect(LEGACY_NS_RE.test(raw), `${f.relPath}: legacy ns token in JSON`).toBe(false);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && ('root' in parsed || 'reference' in parsed)) {
          for (const ref of collectBlueprintRefs(parsed)) {
            expect(CANONICAL_REF_RE.test(ref), `${f.relPath}: non-canonical ref "${ref}"`).toBe(true);
          }
        }
      }
    });

    it('passes node tools/lint/checkPackages.mjs cleanly in mosetta/', async () => {
      const { stdout } = await execFileAsync(process.execPath, ['tools/lint/checkPackages.mjs'], {
        cwd: MOSETTA_ROOT,
      });
      expect(stdout).toBeDefined();
    });
  });
});

describe('Feature 14: Documentation (ADR-0093, ADR-0001 supersession, public guides & private docs)', () => {
  describe('Tier 1: ADR-0093, ADR-0001 status & public guides hygiene', () => {
    it.runIf(HAS_DOCS)('creates ADR-0093-*.md with accepted/implemented status superseding ADR-0001', () => {
      const decisionsDir = path.join(MOSETTA_DOCS_ROOT, 'docs', 'decisions');
      const matches = fs.readdirSync(decisionsDir).filter((n) => /^ADR-0093-.*\.md$/.test(n));
      expect(matches).toHaveLength(1);
      const adr93 = fs.readFileSync(path.join(decisionsDir, matches[0]), 'utf8');
      expect(adr93).toContain('# ADR-0093');
      expect(adr93).toMatch(/принят|принято|реализован|accepted|implemented/i);
      expect(adr93).toContain('ADR-0001');
    });

    it.runIf(HAS_DOCS)('marks ADR-0001-module-name-encoding.md as superseded with a reference to ADR-0093', () => {
      const adr01 = fs.readFileSync(
        path.join(MOSETTA_DOCS_ROOT, 'docs', 'decisions', 'ADR-0001-module-name-encoding.md'),
        'utf8',
      );
      expect(adr01).toMatch(/устарел[ао]?|замен[её]н[ао]?|superseded/i);
      expect(adr01).toContain('ADR-0093');
    });

    it('has zero legacy ns references in any mosetta/apps/docs/guides/*.md file', () => {
      const guidesDir = path.join(MOSETTA_ROOT, 'apps', 'docs', 'guides');
      const guides = fs.readdirSync(guidesDir).filter((n) => n.endsWith('.md'));
      expect(guides.length).toBeGreaterThan(0);
      for (const file of guides) {
        const text = fs.readFileSync(path.join(guidesDir, file), 'utf8');
        expect(LEGACY_NS_RE.test(text), `guides/${file}`).toBe(false);
      }
    });

    it(`has zero legacy manifest or ${LEGACY_DOCS_SITE} references in any mosetta/apps/docs/guides/*.md file`, () => {
      const guidesDir = path.join(MOSETTA_ROOT, 'apps', 'docs', 'guides');
      const guides = fs.readdirSync(guidesDir).filter((n) => n.endsWith('.md'));
      for (const file of guides) {
        const text = fs.readFileSync(path.join(guidesDir, file), 'utf8');
        expect(LEGACY_MANIFEST_RE.test(text), `guides/${file} mentions legacy manifest`).toBe(false);
        expect(text, `guides/${file} mentions stale ${LEGACY_DOCS_SITE} name`).not.toContain(LEGACY_DOCS_SITE);
      }
    });

    it('has zero internal doc leaks in guides and documents package.json exports/mosetta and .mosetta/publish.json', () => {
      const guidesDir = path.join(MOSETTA_ROOT, 'apps', 'docs', 'guides');
      const guides = fs.readdirSync(guidesDir).filter((n) => n.endsWith('.md'));
      const internalLeakRe = /\bADR-\d{3,4}\b|mosetta-docs\/|docs\/requirements\//;
      const combined = [];

      for (const file of guides) {
        const text = fs.readFileSync(path.join(guidesDir, file), 'utf8');
        expect(internalLeakRe.test(text), `guides/${file} leaks internal docs`).toBe(false);
        combined.push(text);
      }
      const corpus = combined.join('\n');
      expect(corpus).toContain('package.json');
      expect(corpus).toContain('exports');
      expect(corpus).toMatch(/"mosetta"|package\.json#mosetta|`mosetta`/);
      expect(corpus).toContain('.mosetta/publish.json');
    });
  });

  describe('Tier 2: Private docs, READMEs, docs:check & ADR uniqueness', () => {
    it.runIf(HAS_DOCS)('updates architecture.md and llm-context.md to ADR-0093 without active legacy prescriptions', () => {
      for (const rel of ['docs/architecture.md', 'docs/llm-context.md']) {
        const text = fs.readFileSync(path.join(MOSETTA_DOCS_ROOT, rel), 'utf8');
        expect(text, rel).toContain('ADR-0093');
        expect(LEGACY_MANIFEST_RE.test(text), `${rel} still contains legacy manifest`).toBe(false);
        expect(LEGACY_NS_RE.test(text), `${rel} still contains legacy ns token`).toBe(false);
      }
    });

    it.runIf(HAS_DOCS)('removes active legacy manifest and legacy ns prescriptions from code-conventions.md and glossary.md', () => {
      for (const rel of ['docs/code-conventions.md', 'docs/glossary.md']) {
        const text = fs.readFileSync(path.join(MOSETTA_DOCS_ROOT, rel), 'utf8');
        expect(LEGACY_MANIFEST_RE.test(text), `${rel} still contains legacy manifest`).toBe(false);
        expect(LEGACY_NS_RE.test(text), `${rel} still contains legacy ns token`).toBe(false);
      }
    });

    it('removes stale legacy manifest and legacy ns instructions from key palette and app README.md files', () => {
      const readmes = [
        'mosetta/packages/ui-kit-react/README.md',
        'mosetta/packages/blog-kit/README.md',
        'mosetta/apps/docs/README.md',
        'mosetta/examples/merch-shop/README.md',
        'mosetta/apps/api/README.md',
        'mosetta-cloud/apps/assistant/README.md',
      ];
      for (const rel of readmes.filter(belongsToCheckout)) {
        const text = fs.readFileSync(resolveWorkspaceRel(rel), 'utf8');
        expect(LEGACY_MANIFEST_RE.test(text), `${rel} contains legacy manifest`).toBe(false);
        expect(LEGACY_NS_RE.test(text), `${rel} contains legacy ns token`).toBe(false);
        expect(text, `${rel} contains stale ${LEGACY_DOCS_SITE} name`).not.toContain(LEGACY_DOCS_SITE);
      }
    });

    it('passes node tools/docs/docs.mjs check cleanly in mosetta/', async () => {
      const { stdout } = await execFileAsync(process.execPath, ['tools/docs/docs.mjs', 'check'], {
        cwd: MOSETTA_ROOT,
      });
      expect(stdout).toContain('0 problem(s)');
    });

    it.runIf(HAS_DOCS)('preserves ADR-0001 for history and keeps exactly one ADR-0093 file in mosetta-docs/docs/decisions/', () => {
      const decisionsDir = path.join(MOSETTA_DOCS_ROOT, 'docs', 'decisions');
      const files = fs.readdirSync(decisionsDir);
      expect(files).toContain('ADR-0001-module-name-encoding.md');
      expect(files.filter((f) => f.startsWith('ADR-0093'))).toHaveLength(1);
    });
  });
});
