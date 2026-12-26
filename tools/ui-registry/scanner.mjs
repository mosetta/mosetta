// Filesystem scanner and strict gate validator for the UI scenario registry.

import fs from 'node:fs';
import path from 'node:path';
import { CASE_ID_RE, SURFACE_ID_RE, parseTestUiRefs, parseUiTags } from './parser.mjs';

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'coverage', 'playwright-report', 'test-results']);

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function isUiSourceFile(_full, name) {
  return (name.endsWith('.ts') || name.endsWith('.tsx')) && !name.endsWith('.d.ts');
}

function isComponentTileFile(_full, name) {
  return name.endsWith('.component.tsx');
}

function isTestFile(_full, name) {
  return /\.(?:test|spec)\.(?:mjs|js|ts|tsx)$/.test(name);
}

function relPath(baseDir, filePath) {
  return path.relative(baseDir, filePath).split(path.sep).join('/');
}

function resolveSurfaceForCase(caseId, surfaceIds) {
  let best = null;
  for (const surfaceId of surfaceIds) {
    if (caseId.startsWith(`${surfaceId}.`)) {
      if (!best || surfaceId.length > best.length) best = surfaceId;
    }
  }
  return best;
}

export function scanUiRegistry({
  requiredSurfaceFiles,
  uiFiles,
  testFiles,
  requireBrowserCoverage = false,
  ignoredExternalRefPrefixes = [],
  baseDir = process.cwd(),
}) {
  const errors = [];
  const surfacesById = new Map();
  const casesById = new Map();
  const noneSurfaces = [];
  const fileTagSummary = new Map();

  const sortedUiFiles = [...new Set([...requiredSurfaceFiles, ...uiFiles])].sort();
  for (const absPath of sortedUiFiles) {
    const file = relPath(baseDir, absPath);
    const source = fs.readFileSync(absPath, 'utf8');
    const parsed = parseUiTags(source, file);
    fileTagSummary.set(absPath, parsed);

    if (parsed.noneSurfaces.length > 0 && parsed.surfaces.length > 0) {
      errors.push({
        code: 'AMBIGUOUS_NONE_SURFACE',
        file,
        line: parsed.noneSurfaces[0].line,
        message: 'File declares both @ui-surface none and a named @ui-surface.',
      });
    }

    for (const noneEntry of parsed.noneSurfaces) {
      noneSurfaces.push(noneEntry);
      if (!noneEntry.reason) {
        errors.push({
          code: 'EMPTY_DESCRIPTION',
          file,
          line: noneEntry.line,
          message: '@ui-surface none requires a reason after "—".',
        });
      }
    }

    for (const surface of parsed.surfaces) {
      if (!SURFACE_ID_RE.test(surface.id)) {
        errors.push({
          code: 'INVALID_SURFACE_ID',
          file,
          line: surface.line,
          message: `Invalid @ui-surface ID "${surface.id}" (expected lowercase dot-separated <area>.<surface>).`,
        });
        continue;
      }
      if (!surface.description) {
        errors.push({
          code: 'EMPTY_DESCRIPTION',
          file,
          line: surface.line,
          message: `@ui-surface "${surface.id}" requires a description.`,
        });
      }
      if (surfacesById.has(surface.id)) {
        const prev = surfacesById.get(surface.id);
        errors.push({
          code: 'DUPLICATE_SURFACE',
          file,
          line: surface.line,
          message: `Duplicate @ui-surface "${surface.id}" (first declared in ${prev.file}:${prev.line}).`,
        });
        continue;
      }
      surfacesById.set(surface.id, { ...surface, caseIds: [] });
    }

    for (const uiCase of parsed.cases) {
      if (!CASE_ID_RE.test(uiCase.id)) {
        errors.push({
          code: 'INVALID_CASE_ID',
          file,
          line: uiCase.line,
          message: `Invalid @ui-case ID "${uiCase.id}" (expected lowercase <surface-id>.<case-slug>).`,
        });
        continue;
      }
      if (!uiCase.description) {
        errors.push({
          code: 'EMPTY_DESCRIPTION',
          file,
          line: uiCase.line,
          message: `@ui-case "${uiCase.id}" requires a description.`,
        });
      }
      if (casesById.has(uiCase.id)) {
        const prev = casesById.get(uiCase.id);
        errors.push({
          code: 'DUPLICATE_CASE',
          file,
          line: uiCase.line,
          message: `Duplicate @ui-case "${uiCase.id}" (first declared in ${prev.file}:${prev.line}).`,
        });
        continue;
      }
      casesById.set(uiCase.id, { ...uiCase, surfaceId: null, jsdomRefs: [], browserRefs: [] });
    }
  }

  const sortedRequired = [...new Set(requiredSurfaceFiles)].sort();
  for (const absPath of sortedRequired) {
    const parsed = fileTagSummary.get(absPath);
    if (!parsed || (parsed.surfaces.length === 0 && parsed.noneSurfaces.length === 0)) {
      errors.push({
        code: 'MISSING_SURFACE',
        file: relPath(baseDir, absPath),
        line: 1,
        message: 'First-party UI tile must declare "@ui-surface <id> — <description>" or "@ui-surface none — <reason>".',
      });
    }
  }

  const surfaceIds = [...surfacesById.keys()];
  for (const uiCase of casesById.values()) {
    const owner = resolveSurfaceForCase(uiCase.id, surfaceIds);
    if (!owner) {
      errors.push({
        code: 'UNKNOWN_SURFACE_FOR_CASE',
        file: uiCase.file,
        line: uiCase.line,
        message: `@ui-case "${uiCase.id}" does not match any declared @ui-surface prefix.`,
      });
      continue;
    }
    uiCase.surfaceId = owner;
    surfacesById.get(owner).caseIds.push(uiCase.id);
  }

  const testRefs = [];
  const sortedTests = [...testFiles].sort((a, b) => a.file.localeCompare(b.file));
  for (const entry of sortedTests) {
    const file = relPath(baseDir, entry.file);
    const source = fs.readFileSync(entry.file, 'utf8');
    const refs = parseTestUiRefs(source, file, entry.kind);
    for (const ref of refs) {
      testRefs.push(ref);
      const target = casesById.get(ref.id);
      if (!target) {
        if (
          ref.kind === 'browser'
          && ignoredExternalRefPrefixes.some((prefix) => ref.id.startsWith(prefix))
        ) {
          continue;
        }
        errors.push({
          code: 'BROKEN_TEST_REF',
          file: ref.file,
          line: ref.line,
          message: `Test references unknown @ui:${ref.id}.`,
        });
        continue;
      }
      if (ref.kind === 'browser') target.browserRefs.push(ref);
      else target.jsdomRefs.push(ref);
    }
  }

  for (const uiCase of casesById.values()) {
    if (uiCase.browser) {
      if (requireBrowserCoverage && uiCase.browserRefs.length === 0) {
        errors.push({
          code: 'MISSING_BROWSER_TEST',
          file: uiCase.file,
          line: uiCase.line,
          message: `@ui-case "${uiCase.id}" is marked [browser] and requires a Playwright browser test (jsdom refs: ${uiCase.jsdomRefs.length}).`,
        });
      }
      continue;
    }
    if (uiCase.jsdomRefs.length === 0 && uiCase.browserRefs.length === 0) {
      errors.push({
        code: 'UNCOVERED_CASE',
        file: uiCase.file,
        line: uiCase.line,
        message: `@ui-case "${uiCase.id}" has no bound automated test (@ui:${uiCase.id}).`,
      });
    }
  }

  const surfaces = [...surfacesById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const cases = [...casesById.values()].sort((a, b) => a.id.localeCompare(b.id));

  return {
    ok: errors.length === 0,
    surfaces,
    noneSurfaces,
    cases,
    testRefs,
    errors,
  };
}

export function collectWorkspaceTargets({ mosettaDir, cloudDir = null, paletteDir = null }) {
  const requiredSurfaceFiles = [];
  const uiFiles = [];
  const testFiles = [];

  const mosettaTileDirs = [
    path.join(mosettaDir, 'node_modules/@mosetta/editor/tiles'),
    ...(paletteDir ? [path.join(paletteDir, 'tiles')] : []),
  ];
  for (const dir of mosettaTileDirs) {
    requiredSurfaceFiles.push(...walkFiles(dir, isComponentTileFile));
    uiFiles.push(...walkFiles(dir, isUiSourceFile));
  }

  const embeddedDir = path.join(mosettaDir, 'node_modules/@mosetta/editor/src/embedded');
  const embeddedEntry = path.join(embeddedDir, 'embeddedEditor.tsx');
  if (fs.existsSync(embeddedEntry)) requiredSurfaceFiles.push(embeddedEntry);
  uiFiles.push(...walkFiles(embeddedDir, isUiSourceFile));

  for (const dir of [
    path.join(mosettaDir, 'packages/integration-tests/test'),
    path.join(mosettaDir, 'packages/unit-tests'),
    path.join(mosettaDir, 'node_modules/@mosetta/editor/test'),
    ...(paletteDir ? [path.join(paletteDir, 'test')] : []),
  ]) {
    for (const file of walkFiles(dir, isTestFile)) {
      testFiles.push({ file, kind: 'jsdom' });
    }
  }

  for (const file of walkFiles(path.join(mosettaDir, 'tools/e2e-canary/tests'), isTestFile)) {
    testFiles.push({ file, kind: 'browser' });
  }

  if (cloudDir) {
    for (const file of walkFiles(path.join(cloudDir, 'packages/unit-tests'), isTestFile)) {
      testFiles.push({ file, kind: 'jsdom' });
    }
  }

  return { requiredSurfaceFiles, uiFiles, testFiles };
}

/** @param {{ mosettaDir: string, cloudDir?: string | null, paletteDir?: string | null, requireBrowserCoverage?: boolean }} opts */
export function scanWorkspace({
  mosettaDir,
  cloudDir = null,
  paletteDir = null,
  requireBrowserCoverage = Boolean(cloudDir) || fs.existsSync(path.join(path.resolve(mosettaDir), 'tools/e2e-canary/tests')),
}) {
  const resolvedMosetta = path.resolve(mosettaDir);
  const resolvedCloud = cloudDir ? path.resolve(cloudDir) : null;
  const baseDir = resolvedCloud ? path.dirname(resolvedMosetta) : resolvedMosetta;
  const targets = collectWorkspaceTargets({ mosettaDir: resolvedMosetta, cloudDir: resolvedCloud, paletteDir });
  const palettePkgName = paletteDir && fs.existsSync(path.join(paletteDir, 'package.json'))
    ? JSON.parse(fs.readFileSync(path.join(paletteDir, 'package.json'), 'utf8')).name
    : null;
  // The public canary exercises separate palette repos and newer Editor surfaces even when their checkouts are absent.
  const externalPrefixes = [
    ...(palettePkgName === '@mosetta/landing' ? [] : ['landing.']),
    ...(palettePkgName === '@mosetta/platform' ? [] : ['platform.']),
    ...(palettePkgName === '@mosetta/forge' ? [] : ['forge.']),
    ...(palettePkgName === '@mosetta/assistant' ? [] : ['assistant.']),
    ...(palettePkgName === '@mosetta/experiments' ? [] : ['experiments.', 'workbench.experiments.']),
    ...(palettePkgName === '@mosetta/telemetry-app' ? [] : ['workbench.telemetry-']),
    ...(palettePkgName === '@mosetta/editor' ? [] : [
      'workbench.media.',
      'workbench.media-picker.',
      'workbench.publish.',
      'workbench.memory.',
      'workbench.distributions.needs-consent-badge',
      'workbench.distributions.server-versions',
      'workbench.assistant.pending-capabilities-notice',
      'workbench.canvas.ab-testing',
      'workbench.tree.ab-badges',
    ]),
  ];
  return scanUiRegistry({
    ...targets,
    requireBrowserCoverage,
    ignoredExternalRefPrefixes: externalPrefixes,
    baseDir,
  });
}
