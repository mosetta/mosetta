/**
 * @doc mosetta push
 *
 * `mosetta push [--root <dir>] [--target <name>] [--dry-run] [--draft [--note <words>]]` — the
 * built distribution released through a platform's API, with no store key on this machine. The
 * CLI describes the build (both catalogs, every file with its SHA-256, the commit it comes from),
 * asks the platform for a plan, and sends the files the plan asks for; the platform checks every
 * byte and applies the release rules on its side. Where to push is the `publish.<target>` entry
 * of `mosetta.json` (`default` when no target is named); who pushes is the token
 * {@link login|mosetta login} kept, or `MOSETTA_TOKEN`. `--dry-run` shows the plan and sends
 * nothing.
 */

/**
 * @topic Drafts
 *
 * `--draft` sends a tile palette's build as a draft instead of a release: no version is spent and
 * the site does not change. The answer is a link to the site with the draft's blocks — the tab
 * shows them on every page, whatever version the pages name, their server sides included — which
 * works for anybody who has it, for a week, nobody signed in. `--note` says what the draft is for;
 * without one, the last commit's subject. A palette keeps its last ten drafts; release once a
 * draft is right.
 */

/**
 * @pitfall A released version never changes
 *
 * The platform refuses a push whose version it already holds with other bytes. Raise the version
 * first ({@link version|mosetta version}) — every tile is named after it, so a page keeps the
 * version it placed until its author updates the block.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { manifestOf } from '@mosetta/build/release';
import { writeTar } from '@mosetta/build/archive';
import { builtDistribution } from './deploy.mjs';
import { brandTargetMismatch, publishTargetOf, tokenFor } from './login.mjs';
import { sectionLog } from './log.mjs';

// `mosetta push`: the built distribution released THROUGH a platform — no store key on this machine.
// The CLI describes the build (both catalogs, every file with its SHA-256, the commit it comes
// from), asks the platform's API for a plan, and sends the files the plan asks for; the platform
// checks every byte and runs the release rules on its side, writing with keys only it holds. Where
// to push is the app's `publish` target in mosetta.json; who pushes is the token `mosetta login`
// kept (or MOSETTA_TOKEN).
//
// `--draft` sends a tile palette's build as a DRAFT instead: the whole build, into the palette's
// pool of drafts — no version spent, the site unchanged; the answer is a link to the site with its
// blocks, for anybody who has it.

/** where the build comes from, as git says — the platform keeps it with the release */
export function provenanceOf(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    return { commit: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: git('status', '--porcelain') !== '' };
  } catch {
    // not a repository: the platform hears of no commit, and a target that takes commits only refuses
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

/**
 * @param root app root (holds dist/ after `mosetta build`, and mosetta.json with its publish targets)
 * @param target the publish target's name in mosetta.json (`default`, `stage`)
 */
export async function push(root, {
  target = 'default',
  dryRun = false,
  draft = false,
  note = null,
  fetchImpl = fetch,
  env = process.env,
  dir,
  provenance = provenanceOf(root),
  log = sectionLog('push'),
} = {}) {
  const where = publishTargetOf(root, target);
  if (!where.api || !where.target) throw new Error(`push: publish.${target} in ${path.join(root, 'mosetta.json')} names no "api" and "target"`);
  let manifestJson = null;
  try {
    manifestJson = JSON.parse(fs.readFileSync(path.join(root, 'mosetta.json'), 'utf8'));
  } catch { /* no manifest or invalid json */ }
  const mismatch = brandTargetMismatch(manifestJson, where);
  if (mismatch) {
    throw new Error(`push: mosetta.json "brand" ("${mismatch.brand}") does not match publish.${target}.target ("palettes/${mismatch.palette}"). Set "brand": "${mismatch.palette}" in mosetta.json and rebuild, or link a site named "${mismatch.brand}" (mosetta site create ${mismatch.brand}).`);
  }
  const held = await tokenFor(where.cabinet, { env, fetchImpl, destination: new URL(where.api).origin, ...(dir ? { dir } : {}) });
  if (!held) throw new Error(`push: not signed in to ${where.cabinet} — mosetta login${target === 'default' ? '' : ` --target ${target}`}`);
  const build = builtDistribution(path.join(root, 'dist'));
  const manifest = await manifestOf(build, provenance);
  // a palette's target has a slash of its own (`palettes/<brand>`): each part encoded, the slash kept
  const base = `${new URL(where.api).origin}/v1/code/${where.target.split('/').map(encodeURIComponent).join('/')}`;
  const authorization = `Bearer ${held.token}`;
  if (draft) {
    // what the draft is for: the author's words, or what the last commit says
    const said = note ?? subjectOf(root);
    const described = said ? { ...manifest, provenance: { ...manifest.provenance, note: said } } : manifest;
    return pushDraft(build, described, { base, authorization, where, dryRun, fetchImpl, log });
  }

  const planned = await fetchImpl(`${base}/plan`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(manifest),
  });
  const plan = await answerOf(planned);
  if (!planned.ok) throw failureOf(planned, plan, 'planning');
  const asked = [...plan.need.public.map((key) => ['public', key]), ...plan.need.private.map((key) => ['private', key])];
  log(`release into "${where.target}" at ${where.api}: new ${plan.fresh.join(', ') || 'nothing'}; ${plan.same} tile(s) as deployed, `
    + `${plan.rebuilt} rebuilt only for a new framework, ${plan.kept} published package(s) kept; ${asked.length} file(s) to send`);
  if (plan.conflicts.length) {
    log(`${plan.conflicts.length} tile(s) differ from their released copies — refused unless only the framework's versions changed: `
      + `${[...new Set(plan.conflicts.map((c) => c.release))].join(', ')}`);
  }
  if (dryRun) return { dryRun: true, ...plan };

  const entries = [{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify(manifest)) }];
  for (const [side, key] of asked) {
    const data = await build.read(side, key);
    if (data === null) throw new Error(`push: ${side} ${key} was asked for but is not in the build`);
    entries.push({ name: `${side}/${key}`, data });
  }
  const pushed = await fetchImpl(`${base}/push`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/x-tar' },
    body: writeTar(entries),
  });
  const answer = await answerOf(pushed);
  if (!pushed.ok || !answer.ok) throw failureOf(pushed, answer, 'pushing');
  const { release } = answer;
  log(`released ${release.fresh.join(', ') || 'nothing new'} into "${where.target}" (${release.uploaded.public} public, ${release.uploaded.private} private file(s)); trace ${release.id}`);
  return release;
}

/** the whole build into the palette's pool of drafts */
async function pushDraft(build, manifest, { base, authorization, where, dryRun, fetchImpl, log }) {
  const brand = /^palettes\/([a-z0-9][a-z0-9-]*)$/.exec(where.target)?.[1];
  if (!brand) throw new Error(`push: a draft goes into a tile palette — "${where.target}" is none (its target is palettes/<brand>)`);
  const files = [...manifest.files.public.map((f) => ['public', f.key]), ...manifest.files.private.map((f) => ['private', f.key])];
  log(`draft of ${brand} at ${where.api}: ${files.length} file(s) to send`);
  if (dryRun) return { dryRun: true, draft: true, files: files.length };
  const entries = [{ name: 'release.json', data: new TextEncoder().encode(JSON.stringify(manifest)) }];
  for (const [side, key] of files) {
    const data = await build.read(side, key);
    if (data === null) throw new Error(`push: ${side} ${key} is in the manifest but not in the build`);
    entries.push({ name: `${side}/${key}`, data });
  }
  const pushed = await fetchImpl(`${base}/draft`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/x-tar' },
    body: writeTar(entries),
  });
  const answer = await answerOf(pushed);
  if (!pushed.ok || !answer.ok) throw failureOf(pushed, answer, 'pushing the draft');
  const { draft } = answer;
  log(`draft #${draft.n} of ${brand} at ${draft.version}: ${draft.blocks.join(', ') || 'no blocks'}`
    + `${answer.evicted?.length ? ` (draft${answer.evicted.length > 1 ? 's' : ''} #${answer.evicted.join(', #')} gone from the pool)` : ''}`);
  if (answer.look) log(`look at the site with its blocks — anybody with the link, for a week: ${answer.look}`);
  return { draft: draft.n, version: draft.version, blocks: draft.blocks, override: `${brand}:${draft.n}`, ...(answer.look ? { look: answer.look } : {}) };
}
