/**
 * @doc mosetta push
 *
 * `mosetta push [--root <dir>] [--target <name>] [--no-build] [--dry-run] [--check] [--json]
 * [--draft [--channel <slug>] [--source <kind>] [--title <text>] [--url <https>] [--note <words>]]`
 * — release a tile palette (or push a draft into a named channel) through a platform's API, with no
 * store key on this machine. By default, `push` builds the palette first unless `--no-build` is
 * given. `--check` verifies the build against the platform catalog and exits non-zero when tiles
 * changed under an already-released version.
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
import { brandTargetMismatch, publishTargetOf, tokenFor } from './login.mjs';
import { sectionLog, silentLog } from './log.mjs';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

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

function readLocalPackageVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' && SEMVER_RE.test(pkg.version) ? pkg.version : null;
  } catch {
    return null;
  }
}

function writeManifestPaletteId(root, paletteId) {
  const manifestPath = path.join(root, 'mosetta.json');
  try {
    const current = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!current || typeof current !== 'object' || Array.isArray(current)) return false;
    if (current.id === paletteId) return false;
    const { id: _previousId, ...rest } = current;
    const updated = { id: paletteId, ...rest };
    fs.writeFileSync(manifestPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function handlePaletteIdResync(root, localId, remoteId, { isCi, log }) {
  if (typeof remoteId !== 'string' || !remoteId || remoteId === localId) return false;
  if (isCi) {
    log(`Warning: local mosetta.json "id" (${localId ?? 'missing'}) differs from remote palette "${remoteId}". Update "id": "${remoteId}" in mosetta.json locally and commit it.`);
    return true;
  }
  if (writeManifestPaletteId(root, remoteId)) {
    log(`Synced "id" in mosetta.json to remote palette "${remoteId}" — commit this change.`);
  }
  return true;
}

async function fetchDraftNextVersion({ apiOrigin, brand, authorization, project, paletteId, fetchImpl }) {
  try {
    const res = await fetchImpl(`${apiOrigin}/v1/palettes/${encodeURIComponent(brand)}/released`, {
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
 * @param {string} root app root (holds dist/ after `mosetta build`, and mosetta.json with its publish targets)
 * @param {{
 *   target?: string,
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
  dryRun = false,
  check = false,
  draft = false,
  noBuild = false,
  json = false,
  note = null,
  channel = null,
  source = null,
  title = null,
  url = null,
  buildFn = null,
  fetchImpl = fetch,
  env = process.env,
  dir,
  provenance = provenanceOf(root),
  log = json ? silentLog : sectionLog('push'),
} = {}) {
  const isCi = Boolean(env?.CI && env.CI !== '0' && env.CI !== 'false');
  const where = publishTargetOf(root, target);
  if (!where.api || !where.target) throw new Error(`push: publish.${target} in ${path.join(root, 'mosetta.json')} names no "api" and "target"`);
  let manifestJson = null;
  try {
    manifestJson = JSON.parse(fs.readFileSync(path.join(root, 'mosetta.json'), 'utf8'));
  } catch { /* no manifest or invalid json */ }
  const mismatch = brandTargetMismatch(manifestJson, where);
  if (mismatch) {
    throw new Error(`push: mosetta.json "brand" ("${mismatch.brand}") does not match publish.${target}.target ("palettes/${mismatch.palette}"). Set "brand": "${mismatch.palette}" in mosetta.json and rebuild, or update publish.${target}.target to "palettes/${mismatch.brand}".`);
  }

  const brand = /^palettes\/([a-z0-9][a-z0-9-]*)$/.exec(where.target)?.[1] ?? null;
  const project = typeof (where.project ?? where.site) === 'string' && (where.project ?? where.site).trim()
    ? (where.project ?? where.site).trim()
    : null;

  let localPaletteId = typeof manifestJson?.id === 'string' && manifestJson.id.trim() ? manifestJson.id.trim() : null;
  if (brand && !localPaletteId && !isCi && manifestJson && typeof manifestJson === 'object') {
    localPaletteId = `pal_${crypto.randomUUID().replace(/-/g, '')}`;
    writeManifestPaletteId(root, localPaletteId);
  }

  const apiOrigin = new URL(where.api).origin;
  const held = await tokenFor(where.cabinet, { env, fetchImpl, destination: apiOrigin, ...(dir ? { dir } : {}) });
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

  const build = builtDistribution(path.join(root, 'dist'));
  const manifest = await manifestOf(build, provenance);
  // a palette's target has a slash of its own (`palettes/<brand>`): each part encoded, the slash kept
  const base = `${apiOrigin}/v1/code/${where.target.split('/').map(encodeURIComponent).join('/')}`;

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
      base,
      authorization,
      extraHeaders,
      localPaletteId,
      isCi,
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
  handlePaletteIdResync(root, localPaletteId, plan.paletteId, { isCi, log });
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
  if (check) return { ok: true, check: true, ...plan };
  if (dryRun) return { dryRun: true, ...plan };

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
  const synced = handlePaletteIdResync(root, localPaletteId, answer.paletteId, { isCi, log });
  const { release } = answer;
  log(`released ${release.fresh.join(', ') || 'nothing new'} into "${where.target}" (${release.uploaded.public} public, ${release.uploaded.private} private file(s)); trace ${release.id}`);
  return {
    ...release,
    ...(answer.paletteId ? { paletteId: answer.paletteId } : {}),
    ...(synced ? { paletteIdSynced: true } : {}),
  };
}

/** the whole build into the palette's named draft channel */
async function pushDraft(build, manifest, { root, base, authorization, extraHeaders, localPaletteId, isCi, where, dryRun, fetchImpl, log }) {
  const brand = /^palettes\/([a-z0-9][a-z0-9-]*)$/.exec(where.target)?.[1];
  if (!brand) throw new Error(`push: a draft goes into a tile palette — "${where.target}" is none (its target is palettes/<brand>)`);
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
  const synced = handlePaletteIdResync(root, localPaletteId, answer.paletteId, { isCi, log });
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
