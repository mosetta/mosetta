/**
 * @doc mosetta push
 *
 * `mosetta push [--root <dir>] [--target <name>] [--no-build] [--dry-run] [--check] [--json]
 * [--cabinet <origin>] [--api <origin>] [--target-path <path>] [--project <name>] [--palette-id <id>] [--auth-origin <origin>]
 * [--draft [--channel <slug>] [--source <kind>] [--title <text>] [--url <https>] [--note <words>]]`
 * — release a tile palette (or push a draft into a named channel) through a platform's API, with no
 * store key on this machine. Configuration resolves in strict precedence:
 * CLI flags > `MOSETTA_*` environment variables > `.mosetta/publish.json`.
 */

/**
 * @topic Drafts
 *
 * `--draft` sends a tile palette's build into a named draft channel (e.g. `pr-42`, `mr-17`,
 * `local-feat-hero`) instead of a release: no version is spent, `package.json` is not modified, and
 * the build automatically targets the next patch version when needed. Each push creates an immutable
 * revision (`pr-42-v1`, `pr-42-v2`, ...) and removes the channel's previous revision plus any tail
 * channels beyond the pool limit.
 */

/**
 * @pitfall A released version never changes
 *
 * The platform refuses a push whose version it already holds with other bytes. Raise the version
 * first ({@link version|mosetta version}) — every tile is named after it, so a page keeps the
 * version it placed until its author updates the block.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { manifestOf } from '@mosetta/build/release';
import { writeTar } from '@mosetta/build/archive';
import { builtDistribution } from './deploy.mjs';
import {
  hasPublishConfigFile,
  packageTargetMismatch,
  parsePaletteTarget,
  publishConfigPath,
  publishTargetOf,
  readPublishConfig,
  tokenFor,
  writePublishConfig,
} from './login.mjs';
import { sectionLog, silentLog } from './log.mjs';
import { checkPushSchemaCompatibility } from './pushSchemaDiff.mjs';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function encodeApiPath(pathStr) {
  return String(pathStr)
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%40/g, '@'))
    .join('/');
}

function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a ?? '');
  const mb = SEMVER_RE.exec(b ?? '');
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function normalizeChannelSlug(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** where the build comes from, as git says — the platform keeps it with the release */
export function provenanceOf(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    return { commit: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: git('status', '--porcelain') !== '' };
  } catch {
    return { commit: null, branch: null, dirty: null };
  }
}

/** the last commit's subject — a draft's note when its author gives none */
function subjectOf(root) {
  try {
    return execFileSync('git', ['log', '-1', '--format=%s'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

async function answerOf(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text.slice(0, 300) } };
  }
}

/** a refusal or failure of the API, said as it said it */
function failureOf(res, body, doing) {
  if (body?.refused) return new Error(body.refused);
  const message = body?.error?.message ?? body?.error?.code ?? `${res.status}`;
  if (res.status === 401) return new Error(`push: the platform did not take the token (${message}) — mosetta login`);
  return new Error(`push: ${doing} failed — ${message}`);
}

function readOptionalPackageJson(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readLocalPackageVersion(root) {
  const pkg = readOptionalPackageJson(root);
  return typeof pkg?.version === 'string' && SEMVER_RE.test(pkg.version) ? pkg.version : null;
}

function writePublishPaletteId(root, target, paletteId) {
  try {
    const { exists, config } = readPublishConfig(root);
    if (!exists) return false;
    const entry = config.targets?.[target];
    if (!entry || typeof entry !== 'object') return false;
    if (entry.paletteId === paletteId) return false;
    writePublishConfig(root, {
      targets: {
        ...config.targets,
        [target]: { ...entry, paletteId },
      },
    });
    return true;
  } catch {
    return false;
  }
}

function handlePaletteIdResync(root, target, localId, remoteId, { isCi, hasPublishFile, log }) {
  if (typeof remoteId !== 'string' || !remoteId || remoteId === localId) return false;
  if (!hasPublishFile) return false;
  if (isCi) {
    log(`Warning: local .mosetta/publish.json targets.${target}.paletteId (${localId ?? 'missing'}) differs from remote palette "${remoteId}". Update "paletteId": "${remoteId}" in .mosetta/publish.json locally or run mosetta link.`);
    return true;
  }
  if (writePublishPaletteId(root, target, remoteId)) {
    log(`Synced targets.${target}.paletteId in .mosetta/publish.json to remote palette "${remoteId}".`);
  }
  return true;
}

async function fetchDraftNextVersion({ apiOrigin, brand, authorization, project, paletteId, fetchImpl }) {
  try {
    const res = await fetchImpl(`${apiOrigin}/v1/palettes/${encodeApiPath(brand)}/released`, {
      headers: {
        authorization,
        accept: 'application/json',
        ...(project ? { 'x-mosetta-project': project } : {}),
        ...(paletteId ? { 'x-mosetta-palette-id': paletteId } : {}),
      },
    });
    if (!res.ok) return null;
    const body = await res.json();
    return {
      nextVersion: typeof body?.nextVersion === 'string' && SEMVER_RE.test(body.nextVersion) ? body.nextVersion : null,
      released: Array.isArray(body?.released) ? new Set(body.released.filter((id) => typeof id === 'string')) : null,
    };
  } catch {
    return null;
  }
}

/**
 * @param {string} root app root (holds dist/ after `mosetta build`)
 * @param {{
 *   target?: string,
 *   cabinet?: string,
 *   api?: string,
 *   targetPath?: string,
 *   project?: string,
 *   paletteId?: string,
 *   authOrigins?: string[],
 *   dryRun?: boolean,
 *   check?: boolean,
 *   draft?: boolean,
 *   noBuild?: boolean,
 *   json?: boolean,
 *   note?: string | null,
 *   channel?: string | null,
 *   source?: string | null,
 *   title?: string | null,
 *   url?: string | null,
 *   buildFn?: ((opts: { root: string, target: string, versionOverride: string | null, released: Set<string> | null }) => Promise<unknown>) | null,
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 *   provenance?: { commit: string | null, branch: string | null, dirty: boolean | null },
 *   log?: (line: string) => unknown,
 * }} [options]
 */
export async function push(root, {
  target = 'default',
  cabinet,
  api,
  targetPath,
  project: projectOpt,
  paletteId: paletteIdOpt,
  authOrigins,
  dryRun = false,
  check = false,
  draft = false,
  allowBreaking = false,
  noBuild = false,
  json = false,
  note = null,
  channel = null,
  source = null,
  title = null,
  url = null,
  buildFn = null,
  evaluate = undefined,
  fetchImpl = fetch,
  env = process.env,
  dir,
  provenance = provenanceOf(root),
  log = json ? silentLog : sectionLog('push'),
} = {}) {
  const isCi = Boolean(env?.CI && env.CI !== '0' && env.CI !== 'false');
  const hasPublishFile = hasPublishConfigFile(root);
  const where = publishTargetOf(root, target, {
    cabinet,
    api,
    targetPath,
    project: projectOpt,
    paletteId: paletteIdOpt,
    authOrigins,
    env,
  });
  if (!where.api || !where.target) {
    throw new Error(`push: targets.${target} in ${publishConfigPath(root)} (or --api / --target-path / MOSETTA_API / MOSETTA_TARGET) must name "api" and "target"`);
  }

  const pkgJson = readOptionalPackageJson(root);
  const mismatch = packageTargetMismatch(pkgJson, where);
  if (mismatch) {
    throw new Error(`push: package.json "name" ("${mismatch.packageName}") does not match publish target "${where.target}". Pass --target-path palettes/${mismatch.packageName} or update .mosetta/publish.json.`);
  }

  const brand = parsePaletteTarget(where.target);
  const project = typeof (where.project ?? where.site) === 'string' && (where.project ?? where.site).trim()
    ? (where.project ?? where.site).trim()
    : null;

  let localPaletteId = typeof where.paletteId === 'string' && where.paletteId.trim() ? where.paletteId.trim() : null;
  if (brand && !localPaletteId && !isCi && hasPublishFile) {
    localPaletteId = `pal_${crypto.randomUUID().replace(/-/g, '')}`;
    writePublishPaletteId(root, target, localPaletteId);
  }

  const apiOrigin = new URL(where.api).origin;
  const cliAuthOrigins = Array.isArray(authOrigins) && authOrigins.length > 0 ? authOrigins : undefined;
  const held = await tokenFor(where.cabinet, {
    env,
    fetchImpl,
    destination: apiOrigin,
    ...(cliAuthOrigins ? { authOrigins: cliAuthOrigins } : {}),
    ...(dir ? { dir } : {}),
  });
  if (!held) throw new Error(`push: not signed in to ${where.cabinet} — mosetta login${target === 'default' ? '' : ` --target ${target}`}`);
  const authorization = `Bearer ${held.token}`;

  const extraHeaders = {
    ...(project ? { 'x-mosetta-project': project } : {}),
    ...(localPaletteId ? { 'x-mosetta-palette-id': localPaletteId } : {}),
  };

  if (!noBuild && typeof buildFn === 'function') {
    let versionOverride = null;
    let released = null;
    if (draft && brand) {
      const meta = await fetchDraftNextVersion({ apiOrigin, brand, authorization, project, paletteId: localPaletteId, fetchImpl });
      if (meta?.released) released = meta.released;
      const pkgVersion = readLocalPackageVersion(root);
      if (meta?.nextVersion && (!pkgVersion || compareSemver(meta.nextVersion, pkgVersion) > 0)) {
        versionOverride = meta.nextVersion;
        log(`draft build: using next version ${versionOverride} (package.json stays at ${pkgVersion ?? 'unknown'})`);
      }
    }
    await buildFn({ root, target, versionOverride, released });
  }

  const build = builtDistribution(path.join(root, 'dist'), { paletteOnly: Boolean(brand) });
  const manifest = await manifestOf(build, provenance);
  // Preserve `@` for scoped package paths (`palettes/@scope/pkg`) while escaping individual segments.
  const base = `${apiOrigin}/v1/code/${encodeApiPath(where.target)}`;

  if (draft) {
    const said = note ?? subjectOf(root);
    const resolvedChannel = normalizeChannelSlug(channel)
      || (provenance?.branch ? `local-${normalizeChannelSlug(provenance.branch)}`.slice(0, 48) : '')
      || 'local';
    const resolvedSource = typeof source === 'string' && source.trim() ? source.trim().toLowerCase() : 'local';
    const draftProvenance = {
      ...manifest.provenance,
      channel: resolvedChannel,
      source: resolvedSource,
      ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {}),
      ...(typeof url === 'string' && url.trim() ? { url: url.trim() } : {}),
      ...(said ? { note: said } : {}),
    };
    const described = { ...manifest, provenance: draftProvenance };
    return pushDraft(build, described, {
      root,
      target,
      base,
      authorization,
      extraHeaders,
      localPaletteId,
      isCi,
      hasPublishFile,
      where,
      dryRun,
      fetchImpl,
      log,
    });
  }

  const planned = await fetchImpl(`${base}/plan`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(manifest),
  });
  const plan = await answerOf(planned);
  if (!planned.ok) throw failureOf(planned, plan, 'planning');
  handlePaletteIdResync(root, target, localPaletteId, plan.paletteId, { isCi, hasPublishFile, log });
  const asked = [...plan.need.public.map((key) => ['public', key]), ...plan.need.private.map((key) => ['private', key])];
  log(`release into "${where.target}" at ${where.api}: new ${plan.fresh.join(', ') || 'nothing'}; ${plan.same} tile(s) as deployed, `
    + `${plan.rebuilt} rebuilt only for a new framework, ${plan.kept} published package(s) kept; ${asked.length} file(s) to send`);
  if (plan.conflicts.length) {
    const conflicted = [...new Set(plan.conflicts.map((c) => c.release))].join(', ');
    log(`${plan.conflicts.length} tile(s) differ from their released copies — refused unless only the framework's versions changed: ${conflicted}`);
    if (check) {
      throw new Error(`version check failed: ${plan.conflicts.length} tile(s) changed under already-released version (${conflicted}). Run "mosetta version patch" (or minor/major) before merging.`);
    }
  }
  const schemaCheck = await checkPushSchemaCompatibility({
    build,
    plan,
    allowBreaking,
    ...(evaluate ? { evaluate } : {}),
    log,
  });
  if (check) return { ok: true, check: true, ...plan, schemaCheck };
  if (dryRun) return { dryRun: true, ...plan, schemaCheck };

  const entries = [{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify(manifest)) }];
  for (const [side, key] of asked) {
    const data = await build.read(side, key);
    if (data === null) throw new Error(`push: ${side} ${key} was asked for but is not in the build`);
    entries.push({ name: `${side}/${key}`, data });
  }
  const pushed = await fetchImpl(`${base}/push`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/x-tar', ...extraHeaders },
    body: writeTar(entries),
  });
  const answer = await answerOf(pushed);
  if (!pushed.ok || !answer.ok) throw failureOf(pushed, answer, 'pushing');
  const synced = handlePaletteIdResync(root, target, localPaletteId, answer.paletteId, { isCi, hasPublishFile, log });
  const { release } = answer;
  log(`released ${release.fresh.join(', ') || 'nothing new'} into "${where.target}" (${release.uploaded.public} public, ${release.uploaded.private} private file(s)); trace ${release.id}`);
  return {
    ...release,
    ...(answer.paletteId ? { paletteId: answer.paletteId } : {}),
    ...(synced ? { paletteIdSynced: true } : {}),
  };
}

/** the whole build into the palette's named draft channel */
async function pushDraft(build, manifest, { root, target, base, authorization, extraHeaders, localPaletteId, isCi, hasPublishFile, where, dryRun, fetchImpl, log }) {
  const brand = parsePaletteTarget(where.target);
  if (!brand) throw new Error(`push: a draft goes into a tile palette — "${where.target}" is none (its target is palettes/<package>)`);
  const files = [...manifest.files.public.map((f) => ['public', f.key]), ...manifest.files.private.map((f) => ['private', f.key])];
  log(`draft of ${brand} (channel: ${manifest.provenance.channel}) at ${where.api}: ${files.length} file(s) to send`);
  if (dryRun) return { dryRun: true, draft: true, channel: manifest.provenance.channel, files: files.length };
  const entries = [{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify(manifest)) }];
  for (const [side, key] of files) {
    const data = await build.read(side, key);
    if (data === null) throw new Error(`push: ${side} ${key} is in the manifest but not in the build`);
    entries.push({ name: `${side}/${key}`, data });
  }
  const pushed = await fetchImpl(`${base}/draft`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/x-tar', ...extraHeaders },
    body: writeTar(entries),
  });
  const answer = await answerOf(pushed);
  if (!pushed.ok || !answer.ok) throw failureOf(pushed, answer, 'pushing the draft');
  const synced = handlePaletteIdResync(root, target, localPaletteId, answer.paletteId, { isCi, hasPublishFile, log });
  const { draft } = answer;
  const cleanupNote = [
    answer.replaced ? `replaced ${answer.replaced}` : null,
    answer.evicted?.length ? `evicted ${answer.evicted.join(', ')}` : null,
  ].filter(Boolean).join('; ');
  log(`draft ${draft.id} of ${brand} at ${draft.version}: ${draft.blocks.join(', ') || 'no blocks'}${cleanupNote ? ` (${cleanupNote})` : ''}`);
  if (answer.look) log(`look at the site with its blocks — anybody with the link, for a week: ${answer.look}`);
  return {
    draft: draft.id,
    channel: draft.channel,
    revision: draft.revision,
    version: draft.version,
    blocks: draft.blocks,
    override: `${brand}:${draft.id}`,
    ...(answer.look ? { look: answer.look } : {}),
    ...(answer.replaced ? { replaced: answer.replaced } : {}),
    ...(answer.evicted?.length ? { evicted: answer.evicted } : {}),
    ...(answer.paletteId ? { paletteId: answer.paletteId } : {}),
    ...(synced ? { paletteIdSynced: true } : {}),
  };
}
