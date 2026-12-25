// Workspace scanner and 100% coverage validator for ServerActions and backend endpoints.
import fs from 'node:fs';
import path from 'node:path';
import {
  ACTION_ID_RE,
  parseActionDeclarations,
  parseActionTags,
  parseTestActionRefs,
  REQUIRED_CLASSES,
} from './parser.mjs';

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.wrangler', '.claude', 'build', 'coverage']);

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, predicate, out);
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function collectSourceFiles(mosettaDir, cloudDir, paletteDir) {
  const files = [];
  const roots = [
    { repo: 'mosetta', base: mosettaDir, dirs: ['apps', 'node_modules/@mosetta/editor/tiles'] },
  ];
  if (cloudDir && fs.existsSync(cloudDir)) {
    roots.push({ repo: 'mosetta-cloud', base: cloudDir, dirs: ['apps'] });
  }
  if (paletteDir) roots.push({ repo: path.basename(paletteDir), base: paletteDir, dirs: ['tiles'] });
  for (const { repo, base, dirs } of roots) {
    for (const sub of dirs) {
      const target = path.join(base, sub);
      const found = walk(
        target,
        (full, name) =>
          name.endsWith('.ts')
          && !name.endsWith('.d.ts')
          && !name.endsWith('.test.ts')
          && full.includes(`${path.sep}tiles${path.sep}`),
      );
      for (const full of found) {
        const rel = `${repo}/${path.relative(base, full).split(path.sep).join('/')}`;
        files.push({ repo, full, rel });
      }
    }
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function collectTestFiles(mosettaDir, cloudDir, paletteDir) {
  const files = [];
  const addFrom = (repo, base, sub, kind) => {
    const dir = path.join(base, sub);
    const found = walk(
      dir,
      (_, name) => /\.(test|spec)\.(ts|tsx|mjs|js)$/.test(name),
    );
    for (const full of found) {
      const rel = `${repo}/${path.relative(base, full).split(path.sep).join('/')}`;
      files.push({ repo, full, rel, kind });
    }
  };

  if (paletteDir) addFrom(path.basename(paletteDir), paletteDir, 'test', 'unit');
  addFrom('mosetta', mosettaDir, 'packages/unit-tests', 'unit');
  addFrom('mosetta', mosettaDir, 'node_modules/@mosetta/editor/test', 'unit');
  addFrom('mosetta', mosettaDir, 'packages/integration-tests/test', 'integration');
  addFrom('mosetta', mosettaDir, 'tools/e2e-canary/tests', 'e2e');
  const scriptsDir = path.join(mosettaDir, 'tools/e2e-canary/scripts');
  for (const full of walk(scriptsDir, (_, name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))) {
    const rel = `mosetta/${path.relative(mosettaDir, full).split(path.sep).join('/')}`;
    files.push({ repo: 'mosetta', full, rel, kind: 'e2e' });
  }
  if (cloudDir && fs.existsSync(cloudDir)) {
    addFrom('mosetta-cloud', cloudDir, 'packages/unit-tests', 'unit');
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * @param {{ mosettaDir: string, cloudDir?: string | null, paletteDir?: string | null, requireE2eCoverage?: boolean }} opts
 */
export function scanActionWorkspace({
  mosettaDir,
  cloudDir = null,
  paletteDir = null,
  requireE2eCoverage = Boolean(cloudDir && fs.existsSync(cloudDir)) || fs.existsSync(path.join(mosettaDir, 'tools/e2e-canary')),
}) {
  const errors = [];
  const sourceFiles = collectSourceFiles(mosettaDir, cloudDir, paletteDir);
  const testFiles = collectTestFiles(mosettaDir, cloudDir, paletteDir);

  const palettePkgName = paletteDir && fs.existsSync(path.join(paletteDir, 'package.json'))
    ? JSON.parse(fs.readFileSync(path.join(paletteDir, 'package.json'), 'utf8')).name
    : null;
  const includesAssistant = palettePkgName === '@mosetta/assistant';
  const includesPlatform = palettePkgName === '@mosetta/platform' || Boolean(paletteDir?.endsWith('/platform'));
  const includesForge = palettePkgName === '@mosetta/forge';
  const includesEditor = palettePkgName === '@mosetta/editor';
  const includesExperiments = palettePkgName === '@mosetta/experiments' || Boolean(paletteDir?.endsWith('/experiments'));
  const includesTelemetry = palettePkgName === '@mosetta/telemetry-app' || Boolean(paletteDir?.endsWith('/telemetry-app'));
  const actionsById = new Map();
  const declarations = [];
  const serverFiles = [];

  for (const sf of sourceFiles) {
    const source = fs.readFileSync(sf.full, 'utf8');
    const decls = parseActionDeclarations(source, sf.rel);
    const { cases, noneSurfaces } = parseActionTags(source, sf.rel);

    const isServerEntry = sf.rel.endsWith('.server.ts');
    if (isServerEntry) {
      serverFiles.push({
        file: sf.rel,
        repo: sf.repo,
        declarationCount: decls.length,
        caseCount: cases.length,
        ignored: noneSurfaces.length > 0,
      });
    }

    for (const c of cases) {
      if (!c.id || !ACTION_ID_RE.test(c.id)) {
        errors.push({
          code: 'INVALID_ACTION_ID',
          file: c.file,
          line: c.line,
          message: `Invalid @action-case id "${c.id}" (expected dot-separated lowercase segments, e.g. cabinet.projects.create-site)`,
        });
        continue;
      }
      if (actionsById.has(c.id)) {
        const prev = actionsById.get(c.id);
        errors.push({
          code: 'DUPLICATE_ACTION_ID',
          file: c.file,
          line: c.line,
          message: `Duplicate @action-case "${c.id}" (already defined at ${prev.file}:${prev.line})`,
        });
        continue;
      }
      const missingClasses = REQUIRED_CLASSES.filter((cls) => !c.classes.includes(cls));
      if (missingClasses.length > 0) {
        errors.push({
          code: 'MISSING_SCENARIO_CLASS',
          file: c.file,
          line: c.line,
          message: `@action-case "${c.id}" is missing required scenario classes: ${missingClasses.join(', ')} (declare [${REQUIRED_CLASSES.join(',')}])`,
        });
      }
      actionsById.set(c.id, {
        ...c,
        repo: sf.repo,
        refs: [],
      });
    }

    for (const d of decls) {
      declarations.push(d);
      const matchingCase = cases.find((c) => c.line <= d.line && d.line - c.line <= 15);
      if (!matchingCase) {
        errors.push({
          code: 'UNANNOTATED_ACTION',
          file: d.file,
          line: d.line,
          message: `@${d.kind}(${d.token}) has no preceding @action-case tag within 15 lines`,
        });
      }
    }

    if (isServerEntry && decls.length === 0 && cases.length === 0 && noneSurfaces.length === 0) {
      // Allow barrel defineServerSide files that re-export/wire actions from sibling modules.
      const wiresExternal = /defineServerSide\s*\(\s*\{[\s\S]*?services\s*:\s*\[[^\]]+\S[^\]]*\]/.test(source);
      if (!wiresExternal) {
        errors.push({
          code: 'UNANNOTATED_SERVER_FILE',
          file: sf.rel,
          line: 1,
          message: 'Server file has 0 declared actions and no @action-surface none annotation',
        });
      }
    }
  }

  for (const tf of testFiles) {
    const source = fs.readFileSync(tf.full, 'utf8');
    const refs = parseTestActionRefs(source, tf.rel, tf.kind);
    for (const ref of refs) {
      const target = actionsById.get(ref.id);
      if (!target) {
        if (
          ref.kind === 'e2e' && (
            (!includesAssistant && ref.id.startsWith('assistant.'))
            || (!includesPlatform && ref.id.startsWith('platform.'))
            || (!includesForge && ref.id.startsWith('forge.'))
            || (!includesEditor && ref.id.startsWith('editor.memory.'))
            || (!includesExperiments && ref.id.startsWith('experiments.'))
            || (!includesTelemetry && ref.id.startsWith('telemetry.'))
          )
        ) {
          continue;
        }
        errors.push({
          code: 'UNKNOWN_ACTION_REF',
          file: ref.file,
          line: ref.line,
          message: `Test references unknown @action:${ref.id}`,
        });
      } else {
        target.refs.push(ref);
      }
    }
  }

  for (const action of actionsById.values()) {
    if (action.refs.length === 0) {
      errors.push({
        code: 'UNCOVERED_ACTION',
        file: action.file,
        line: action.line,
        message: `@action-case "${action.id}" has no bound @action:${action.id} test`,
      });
    }
    if (requireE2eCoverage && action.classes.includes('e2e') && !action.refs.some((r) => r.kind === 'e2e')) {
      errors.push({
        code: 'MISSING_E2E_ACTION_REF',
        file: action.file,
        line: action.line,
        message: `@action-case "${action.id}" is marked [e2e] and requires at least one @action:${action.id} reference in e2e-canary (tests/*.spec.mjs or scripts/*.mjs)`,
      });
    }
  }

  const actions = [...actionsById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const covered = actions.filter((a) => a.refs.length > 0).length;
  const classCounts = Object.fromEntries(
    REQUIRED_CLASSES.map((cls) => [
      cls,
      actions.filter((a) => a.classes.includes(cls) && a.refs.length > 0).length,
    ]),
  );
  const e2eRequiredItems = actions.filter((a) => a.classes.includes('e2e'));
  const levels = {
    unit: actions.filter((a) => a.refs.some((r) => r.kind === 'unit')).length,
    integration: actions.filter((a) => a.refs.some((r) => r.kind === 'integration')).length,
    e2e: actions.filter((a) => a.refs.some((r) => r.kind === 'e2e')).length,
    e2eRequired: e2eRequiredItems.length,
    e2eRequiredCovered: e2eRequiredItems.filter((a) => a.refs.some((r) => r.kind === 'e2e')).length,
  };

  return {
    ok: errors.length === 0,
    errors,
    serverFiles,
    declarationsCount: declarations.length,
    actions: {
      total: actions.length,
      covered,
      uncovered: actions.filter((a) => a.refs.length === 0).map((a) => a.id),
      classes: classCounts,
      levels,
      items: actions,
    },
  };
}
