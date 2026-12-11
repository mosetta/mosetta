import {
  checkSettings,
  diffSettingsSchemas,
  runSettingsMigrations,
  synthesizeSampleFromSchema,
} from '@mosetta/settings/portable';
import { parseTileId, tileArtifactPath } from '@mosetta/runtime/naming';
import { evaluateModule } from './evaluate.mjs';

function tileDirOf(id) {
  const parsed = parseTileId(id);
  return parsed ? `${parsed.pkg}@${parsed.version}/${parsed.tile}` : null;
}

function decodeJson(bytes) {
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function loadBuiltComponentsByPkg(build) {
  const byPkg = new Map();
  for (const entity of build?.catalogs?.public ?? []) {
    const ref = entity?.reference;
    if (ref?.type !== 'component' || !ref.namespace || !ref.name || !ref.version) continue;
    const jsonKey = tileArtifactPath(entity.id, 'json');
    const fullDescriptor = jsonKey ? (decodeJson(await build.read('public', jsonKey)) ?? entity) : entity;
    let entry = byPkg.get(ref.namespace);
    if (!entry) {
      entry = { version: ref.version, blocks: new Map() };
      byPkg.set(ref.namespace, entry);
    }
    entry.blocks.set(ref.name, fullDescriptor);
  }
  return byPkg;
}

async function verifyMigrationAgainstPrev({
  build,
  nextDescriptor,
  prevBlock,
  prevVersion,
  nextVersion,
  evaluate,
}) {
  const migrationsMeta = nextDescriptor?.migrations;
  if (!migrationsMeta?.file || !Array.isArray(migrationsMeta.versions) || !migrationsMeta.versions.length) {
    return { ok: false, reason: 'no `migrations` exported in *.settings.ts' };
  }
  const dir = tileDirOf(nextDescriptor.id);
  const migKey = dir ? `${dir}/${migrationsMeta.file}` : migrationsMeta.file;
  const bytes = await build.read('public', migKey);
  if (!bytes) {
    return { ok: false, reason: `migration artifact "${migKey}" missing from build` };
  }
  const jsCode = new TextDecoder().decode(bytes);
  let mod;
  try {
    mod = await evaluate(jsCode);
  } catch (err) {
    return { ok: false, reason: `failed to evaluate migrations: ${err instanceof Error ? err.message : String(err)}` };
  }
  const sample = prevBlock.defaultSettings && typeof prevBlock.defaultSettings === 'object'
    ? prevBlock.defaultSettings
    : synthesizeSampleFromSchema(prevBlock.settings);
  const run = runSettingsMigrations({
    migrations: mod?.migrations,
    settings: sample,
    fromVersion: prevVersion,
    toVersion: nextVersion,
  });
  if (!run.ok) {
    return { ok: false, reason: `migration step ${run.failedStep} failed: ${run.message}` };
  }
  if (!run.appliedSteps.length) {
    return { ok: false, reason: `no migration step found for (${prevVersion}, ${nextVersion}]` };
  }
  const merged = {
    ...(nextDescriptor.defaultSettings && typeof nextDescriptor.defaultSettings === 'object' ? nextDescriptor.defaultSettings : {}),
    ...run.settings,
  };
  const issues = checkSettings(nextDescriptor.settings, merged);
  if (issues.length) {
    const detail = issues.slice(0, 4).map((i) => `${i.path || '$root'}: ${i.message}`).join('; ');
    return { ok: false, reason: `migrated settings failed v${nextVersion} schema (${detail})` };
  }
  return { ok: true, appliedSteps: run.appliedSteps };
}

/**
 * Checks built tile settings schemas against `plan.previousReleases` before uploading in `mosetta push`.
 * Breaking changes require either a passing `migrations` chain in `*.settings.ts` or `--allow-breaking`.
 */
/**
 * @param {{ build: any, plan: any, allowBreaking?: boolean, evaluate?: any, log?: (line: string) => unknown }} options
 */
export async function checkPushSchemaCompatibility({
  build,
  plan,
  allowBreaking = false,
  evaluate = evaluateModule,
  log = () => undefined,
}) {
  const previousReleases = Array.isArray(plan?.previousReleases) ? plan.previousReleases : [];
  if (!previousReleases.length) return { checked: 0, migrated: [], breaking: [] };

  const builtByPkg = await loadBuiltComponentsByPkg(build);
  const migrated = [];
  const breaking = [];
  let checked = 0;

  for (const prev of previousReleases) {
    const nextPkg = builtByPkg.get(prev.pkg);
    if (!nextPkg || nextPkg.version === prev.version) continue;
    for (const prevBlock of prev.blocks ?? []) {
      checked += 1;
      const nextDescriptor = nextPkg.blocks.get(prevBlock.name);
      if (!nextDescriptor) {
        breaking.push({
          pkg: prev.pkg,
          block: prevBlock.name,
          fromVersion: prev.version,
          toVersion: nextPkg.version,
          reason: `block "${prevBlock.name}" was removed in ${nextPkg.version}`,
          changes: [{ path: '$block', kind: 'block_removed', message: `block "${prevBlock.name}" removed` }],
        });
        continue;
      }
      if (!prevBlock.settings || !nextDescriptor.settings) continue;
      const diff = diffSettingsSchemas(prevBlock.settings, nextDescriptor.settings);
      if (!diff.hasBreaking) continue;

      const verification = await verifyMigrationAgainstPrev({
        build,
        nextDescriptor,
        prevBlock,
        prevVersion: prev.version,
        nextVersion: nextPkg.version,
        evaluate,
      });
      if (verification.ok) {
        migrated.push({
          pkg: prev.pkg,
          block: prevBlock.name,
          fromVersion: prev.version,
          toVersion: nextPkg.version,
          appliedSteps: verification.appliedSteps,
        });
        log(`schema check: ${prev.pkg}/${prevBlock.name} (${prev.version} -> ${nextPkg.version}) breaking change covered by migrations [${verification.appliedSteps.join(', ')}]`);
      } else {
        breaking.push({
          pkg: prev.pkg,
          block: prevBlock.name,
          fromVersion: prev.version,
          toVersion: nextPkg.version,
          reason: verification.reason,
          changes: diff.breaking,
        });
      }
    }
  }

  if (breaking.length) {
    const lines = breaking.map((item) => {
      const details = item.changes.map((c) => `${c.path}: ${c.message}`).join('; ');
      return `  - ${item.pkg}/${item.block} (${item.fromVersion} -> ${item.toVersion}): ${details} [${item.reason}]`;
    });
    const summary = `breaking settings schema change(s) detected:\n${lines.join('\n')}`;
    if (allowBreaking) {
      log(`Warning (--allow-breaking): ${summary}`);
    } else {
      throw new Error(`push refused: ${summary}\nAdd a pure \`migrations\` step in <block>.settings.ts or re-run with --allow-breaking.`);
    }
  }

  return { checked, migrated, breaking };
}
