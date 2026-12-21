import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
// Use the same semver implementation as the normal Changesets release.
const semver = createRequire(require.resolve('@changesets/cli/package.json'))('semver');
const REGISTRY = 'https://registry.npmjs.org';
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
// npm can accept a publish several minutes before serving the exact version.
const VISIBILITY_TIMEOUT_MS = 15 * 60_000;
const VISIBILITY_POLL_MS = 10_000;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const pin = ({ name, version }) => `${name}@${version}`;

export function releasePlan(commit) {
  if (!/^[0-9a-f]{40}$/i.test(commit ?? '')) throw new Error('Expected the full release commit SHA');
  git('merge-base', '--is-ancestor', commit, 'origin/main');
  git('merge-base', '--is-ancestor', commit, 'HEAD');
  const files = git('diff', '--name-only', '--diff-filter=M', '-z', `${commit}^1`, commit, '--', ':(glob)packages/*/package.json')
    .split('\0').filter(Boolean);
  const plan = [];
  for (const file of files) {
    const previous = JSON.parse(git('show', `${commit}^1:${file}`));
    const { name, version, private: isPrivate } = JSON.parse(git('show', `${commit}:${file}`));
    if (!isPrivate && name === previous.name && semver.valid(version) && semver.valid(previous.version)
      && semver.gt(version, previous.version)) {
      plan.push({ name, version, directory: dirname(file) });
    }
  }
  if (!plan.length) throw new Error('No public package version bumps in the release commit');
  if (new Set(plan.map(({ name }) => name)).size !== plan.length) throw new Error('Duplicate package names in the release commit');
  return plan;
}

function workspaceNames() {
  const names = new Set();
  for (const top of ['packages', 'apps']) {
    for (const entry of readdirSync(top, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(top, entry.name, 'package.json');
      if (existsSync(file)) names.add(JSON.parse(readFileSync(file, 'utf8')).name);
    }
  }
  return names;
}

export function workspaceDependencies(manifest, workspace) {
  const dependencies = new Map();
  for (const field of RUNTIME_FIELDS) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (spec.startsWith('workspace:')) throw new Error(`Unresolved packed workspace dependency ${name}`);
      const target = spec.startsWith('npm:') ? spec.slice(4) : `${name}@${spec}`;
      const separator = target.lastIndexOf('@');
      const targetName = target.slice(0, separator);
      const version = semver.valid(target.slice(separator + 1));
      if (workspace.has(targetName) && version) {
        const dependency = { name: targetName, version };
        dependencies.set(pin(dependency), dependency);
      }
    }
  }
  return [...dependencies.values()];
}

function packRelease(item, commit, workspace, scratch) {
  const current = JSON.parse(readFileSync(join(item.directory, 'package.json'), 'utf8'));
  if (current.private || current.name !== item.name || current.version !== item.version) {
    throw new Error('Current manifest does not match the public release version');
  }
  if (git('diff', '--name-only', commit, 'HEAD', '--', item.directory).trim()) {
    throw new Error('Package changed after the release commit');
  }
  const destination = mkdtempSync(join(scratch, 'package-'));
  execFileSync('pnpm', ['pack', '--pack-destination', destination], { cwd: item.directory, stdio: ['ignore', 'pipe', 'inherit'] });
  const tarballs = readdirSync(destination).filter((file) => file.endsWith('.tgz'));
  if (tarballs.length !== 1) throw new Error('Expected one package tarball');
  const tarball = join(destination, tarballs[0]);
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }));
  if (manifest.private || manifest.name !== item.name || manifest.version !== item.version) {
    throw new Error('Packed manifest does not match the public release version');
  }
  return { tarball, dependencies: workspaceDependencies(manifest, workspace) };
}

async function publishedOnNpm({ name, version }) {
  const url = new URL(`${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`);
  // An exact version lookup before publishing can leave a cached 404 at the registry edge.
  url.searchParams.set('mosetta-resume', randomUUID());
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Registry lookup failed for ${name}@${version} (HTTP ${response.status})`);
  }
  const manifest = await response.json();
  if (manifest.name !== name || manifest.version !== version) throw new Error(`Unexpected registry response for ${name}@${version}`);
  return true;
}

function publishPackage(_item, { tarball }) {
  execFileSync('npm', ['publish', tarball, '--access', 'public', '--provenance', '--tag', 'latest', '--registry', REGISTRY], {
    cwd: dirname(tarball), stdio: 'inherit',
  });
}

async function confirmSubmitted(submitted, available, outcomes, now) {
  const confirmed = await Promise.all([...submitted].map(async ([item, deadline]) => {
    let lookupError;
    try {
      if (await available(item, true)) {
        outcomes.set(item, 'published');
        submitted.delete(item);
        return true;
      }
    } catch (error) {
      lookupError = error.message;
    }
    if (now() >= deadline) {
      const reason = `Publish succeeded, but npm has not served the version after ${VISIBILITY_TIMEOUT_MS / 60_000} minutes`;
      outcomes.set(item, `failed — ${reason}${lookupError ? ` (${lookupError})` : ''}`);
      submitted.delete(item);
    }
    return false;
  }));
  return confirmed.some(Boolean);
}

export async function resumeRelease(plan, { lookup, pack, publish, wait = delay, now = Date.now }) {
  const seen = new Map();
  async function available(item, refresh = false) {
    const key = pin(item);
    if (refresh || !seen.has(key)) seen.set(key, await lookup(item));
    return seen.get(key);
  }
  const outcomes = new Map();
  const pending = new Map();
  for (const item of plan) {
    try {
      if (await available(item)) outcomes.set(item, 'already published');
      else pending.set(item, await pack(item));
    } catch (error) {
      outcomes.set(item, `failed — ${error.message}`);
    }
  }
  const blocked = new Map();
  const submitted = new Map();
  let progressed;
  do {
    progressed = false;
    for (const [item, packed] of pending) {
      try {
        const missing = [];
        for (const dependency of packed.dependencies) {
          if (!await available(dependency)) missing.push(pin(dependency));
        }
        if (missing.length) {
          blocked.set(item, `blocked — waiting for ${missing.join(', ')}`);
          continue;
        }
        pending.delete(item);
        try {
          await publish(item, packed);
        } catch (error) {
          if (!await available(item, true)) throw error;
          outcomes.set(item, 'already published');
          progressed = true;
          continue;
        }
        submitted.set(item, now() + VISIBILITY_TIMEOUT_MS);
      } catch (error) {
        outcomes.set(item, `failed — ${error.message}`);
      } finally {
        if (outcomes.has(item)) pending.delete(item);
      }
    }
    progressed = await confirmSubmitted(submitted, available, outcomes, now) || progressed;
    if (submitted.size && !progressed) {
      const next = Math.min(now() + VISIBILITY_POLL_MS, ...submitted.values());
      await wait(Math.max(0, next - now()));
    }
  } while (submitted.size || (progressed && pending.size));
  return plan.map((item) => ({ package: pin(item), result: outcomes.get(item) ?? blocked.get(item) }));
}

async function main(commit) {
  const plan = releasePlan(commit);
  const workspace = workspaceNames();
  const scratch = mkdtempSync(join(tmpdir(), 'mosetta-npm-resume-'));
  let outcomes;
  try {
    outcomes = await resumeRelease(plan, {
      lookup: publishedOnNpm,
      pack: (item) => packRelease(item, commit, workspace, scratch),
      publish: publishPackage,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const summary = outcomes.map(({ package: name, result }) => `- ${name} — ${result}`).join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### npm release resume\n\n${summary}\n`);
  }
  if (outcomes.some(({ result }) => result !== 'published' && result !== 'already published')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2]);
}
