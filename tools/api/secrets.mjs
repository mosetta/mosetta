// The platform API's Worker deployed WITH its secrets — never one moment without them. Run it from
// the repository root, signed in to wrangler:
//
//   node tools/api/secrets.mjs                     # prod: api.mosetta.org
//   node tools/api/secrets.mjs --target stage      # stage: api.mosetta.dev (closed to ALLOWED_IPS)
//   node tools/api/secrets.mjs --target stage --allow "203.0.113.7"
//   node tools/api/secrets.mjs [--target stage] --check   # compose and check them, deploy nothing
//
// What it puts, and never prints — composed from the local store files (gitignored):
// - PROVIDERS — the API's own stores, READ only: apps/api/.mosetta/providers[.stage].json;
// - PUBLISH_TARGETS — the code stores the API publishes into, with their write keys: `platform`
//   from apps/platform/.mosetta/providers[.stage].json, `cabinet` from apps/cabinet/…; their
//   publishers (`--publishers "github:<login>,…"`; default — the operator on prod, the stage
//   tester on stage) and whether they take builds of a commit only (prod: yes, stage: no);
// - ALLOWED_IPS — stage only: this machine's address, or --allow.
// The secrets travel to Cloudflare in a file of a private temporary folder, removed at the end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const target = opt('--target');
if (target !== undefined && target !== 'stage') fail(`--target is "stage" or nothing (prod), not "${target}"`);
const stage = target === 'stage';
const suffix = stage ? '.stage' : '';

function fail(message) {
  console.error(`api secrets: ${message}`);
  process.exit(1);
}

const registry = (file) => {
  const full = path.join(repo, file);
  if (!fs.existsSync(full)) fail(`${file} is missing — the store files come first`);
  const value = JSON.parse(fs.readFileSync(full, 'utf8'));
  if (!Array.isArray(value)) fail(`${file} is not a list of providers`);
  return value;
};

/** a store pair the API may write — the writable s3 code providers of an app's registry */
function targetFrom(file, publishers, requireClean) {
  const providers = registry(file).filter((p) => (p.store === 'public-code' || p.store === 'private-code') && p.intent === 'read-write' && p.connector?.transport === 's3');
  for (const store of ['public-code', 'private-code']) {
    if (providers.filter((p) => p.store === store).length !== 1) fail(`${file}: one writable s3 ${store} provider is needed`);
  }
  return { providers, publishers, requireClean };
}

const publishers = (opt('--publishers') ?? (stage ? 'test:stage-tester' : 'github:johnsutray')).split(',').map((p) => p.trim()).filter(Boolean);
const secrets = {
  // the API's own stores: read — its code is released around it, by the operator
  PROVIDERS: JSON.stringify(registry(`apps/api/.mosetta/providers${suffix}.json`).map((p) => ({ ...p, intent: 'read' }))),
  PUBLISH_TARGETS: JSON.stringify({
    platform: targetFrom(`apps/platform/.mosetta/providers${suffix}.json`, publishers, !stage),
    cabinet: targetFrom(`apps/cabinet/.mosetta/providers${suffix}.json`, publishers, !stage),
  }),
};

if (stage) {
  let allow = opt('--allow');
  if (!allow) {
    const trace = await fetch('https://mosetta.org/cdn-cgi/trace').then((r) => r.text());
    allow = /^ip=(.+)$/m.exec(trace)?.[1]?.trim();
    if (!allow) fail('could not learn this machine\'s address — pass --allow');
    if (allow.includes(':')) fail('this machine reaches out over IPv6 — pass --allow "<its /64>" as the stage bootstrap does');
  }
  secrets.ALLOWED_IPS = allow;
}

if (args.includes('--check')) {
  // what would go, by name only: the targets, their stores, their publishers — never a value
  const targets = JSON.parse(secrets.PUBLISH_TARGETS);
  for (const [name, entry] of Object.entries(targets)) {
    const stores = entry.providers.map((p) => `${p.store} ${p.connector.bucket}/${p.connector.prefix ?? ''}`).join(', ');
    console.log(`api secrets: target ${name} — ${stores}; publishers ${entry.publishers.join(', ')}; ${entry.requireClean ? 'commits only' : 'any tree'}`);
  }
  const own = JSON.parse(secrets.PROVIDERS).map((p) => `${p.store} ${p.intent} ${p.connector.bucket ?? p.connector.url}`).join(', ');
  console.log(`api secrets: own stores — ${own}`);
  console.log(`api secrets: would put ${Object.keys(secrets).join(', ')} — nothing deployed (--check)`);
  process.exit(0);
}

const wrangler = process.env.WRANGLER || 'wrangler';
const probe = spawnSync(wrangler, ['--version'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0) fail(`"${wrangler}" does not run here — use a shell where \`wrangler --version\` works, or set WRANGLER=/path/to/wrangler`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-api-'));
fs.chmodSync(dir, 0o700);
let failure = null;
try {
  const file = path.join(dir, 'secrets.json');
  fs.writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  // the environment named outright — prod is the top level (`--env=`), never a guess of wrangler's
  const command = ['deploy', '-c', 'wrangler.jsonc', `--env=${stage ? 'stage' : ''}`, '--secrets-file', file];
  console.log(`api secrets: wrangler ${command.slice(0, -1).join(' ')} <file> (${Object.keys(secrets).join(', ')}; publishers ${publishers.join(', ')})`);
  const run = spawnSync(wrangler, command, { cwd: path.join(repo, 'apps/api'), stdio: 'inherit' });
  if (run.error || run.status !== 0) failure = `wrangler ${run.error ? `did not start (${run.error.code})` : `exited with ${run.status}`}`;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
if (failure) fail(failure);
console.log('api secrets: done');
