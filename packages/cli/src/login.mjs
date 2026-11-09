/**
 * @doc mosetta login
 *
 * `mosetta login [--target <name> | --cabinet <origin>] [--no-browser]` — the CLI signs in to a
 * platform installation the way `gh auth login` does: it asks the installation's cabinet for a
 * sign-in, shows a code and opens the cabinet's page for it; the person, signed in there, allows
 * it, and the CLI gets a token of the platform. The token is kept in the person's config folder
 * (`~/.config/mosetta`, or `$MOSETTA_CONFIG_DIR`), readable by them only, one per installation;
 * `MOSETTA_TOKEN` in the environment (CI, an assistant) wins over it. The installation is the
 * `publish.<target>` entry of `mosetta.json` — its `cabinet` — or the origin `--cabinet` names.
 * `mosetta logout` forgets the token here; revoke it in the cabinet's access tokens to end it
 * everywhere.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// `mosetta login`: the CLI signs in to a platform installation the way `gh auth login` does — by a
// code the person approves in the browser (a device flow). The CLI asks the cabinet for a sign-in,
// shows the code and opens the cabinet's page for it; the person, signed in there, allows it; the
// CLI, polling with a secret only it holds, gets a token of the platform. The token is kept in the
// person's config folder (readable by them only), one per installation — `MOSETTA_TOKEN` (CI, an
// assistant) wins over it.

/**
 * Where an app is published: the `publish` entry of its mosetta.json, by target (`default`, `stage`)
 * — `{ "cabinet": "https://mosetta.org", "api": "https://api.mosetta.org", "target": "platform" }`.
 * Not a secret: it is committed with the app. An explicit `cabinet` (a flag) wins over it.
 */
export function publishTargetOf(root, name = 'default', { cabinet } = {}) {
  let entry = null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'mosetta.json'), 'utf8'));
    entry = manifest?.publish?.[name] ?? null;
  } catch { /* no manifest — the flags must say it */ }
  const chosen = { ...(entry ?? {}), ...(cabinet ? { cabinet } : {}) };
  if (!chosen.cabinet) {
    throw new Error(`no installation to sign in to: ${path.join(root, 'mosetta.json')} has no publish.${name}.cabinet — or name one with --cabinet <origin>`);
  }
  return chosen;
}

/** where the CLI keeps what is the person's: `$MOSETTA_CONFIG_DIR`, or `~/.config/mosetta` */
export function configDir(env = process.env) {
  if (env.MOSETTA_CONFIG_DIR) return env.MOSETTA_CONFIG_DIR;
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'mosetta');
}

const credentialsFile = (dir) => path.join(dir, 'credentials.json');

function readCredentials(dir) {
  try {
    const value = JSON.parse(fs.readFileSync(credentialsFile(dir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** the credentials file rewritten whole: the folder and the file the person's only */
function writeCredentials(dir, all) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = credentialsFile(dir);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** an installation by its cabinet's origin — `https://mosetta.org` */
export const installationOf = (cabinet) => new URL(cabinet).origin;

/** the token this CLI acts with on an installation: `MOSETTA_TOKEN`, else the one `login` kept, else null */
export function tokenFor(cabinet, { env = process.env, dir = configDir(env), now = new Date() } = {}) {
  if (env.MOSETTA_TOKEN) return { token: env.MOSETTA_TOKEN, from: 'MOSETTA_TOKEN' };
  const kept = readCredentials(dir)[installationOf(cabinet)];
  if (!kept?.token) return null;
  if (kept.expiresAt && Date.parse(kept.expiresAt) <= now.getTime()) return null;
  return { token: kept.token, from: credentialsFile(dir), login: kept.login, expiresAt: kept.expiresAt };
}

export function forget(cabinet, { dir = configDir() } = {}) {
  const all = readCredentials(dir);
  const key = installationOf(cabinet);
  if (!(key in all)) return false;
  delete all[key];
  writeCredentials(dir, all);
  return true;
}

/** the person's browser on the page — best effort: the address is printed either way */
export function openInBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch { /* no browser here — the printed address is enough */ }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sign in to the installation whose cabinet is `cabinet`; keeps the token and answers who signed in.
 * @param fetchImpl the network (tests answer from the cabinet's own handler)
 */
export async function login(cabinet, {
  label = `CLI on ${os.hostname()}`,
  fetchImpl = fetch,
  sleep = pause,
  open = openInBrowser,
  log = (line) => console.log(line),
  dir = configDir(),
  now = () => new Date(),
} = {}) {
  const origin = installationOf(cabinet);
  const asked = await fetchImpl(`${origin}/__mosetta__/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  if (!asked.ok) throw new Error(`login: ${origin} did not start a sign-in (${asked.status} ${(await asked.text()).slice(0, 200)})`);
  const { userCode, pollSecret, verifyUrl, interval, expiresAt } = await asked.json();
  log(`Open ${verifyUrl} and allow the sign-in — the page shows the code ${userCode}.`);
  open(verifyUrl);
  const every = Math.max(1, Number(interval) || 3) * 1000;
  while (now().getTime() < Date.parse(expiresAt)) {
    await sleep(every);
    const polled = await fetchImpl(`${origin}/__mosetta__/sign-in/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pollSecret }),
    });
    if (polled.status === 202) {
      await polled.arrayBuffer();
      continue;
    }
    if (!polled.ok) throw new Error(`login: the sign-in was not allowed in time, or was used already — run mosetta login again (${polled.status})`);
    const got = await polled.json();
    const all = readCredentials(dir);
    all[origin] = { token: got.token, via: got.user.via, login: got.user.login, label: got.label, expiresAt: got.expiresAt };
    writeCredentials(dir, all);
    log(`Signed in to ${origin} as ${got.user.login}; the token lives until ${got.expiresAt.slice(0, 10)} (revoke it in the cabinet's access tokens).`);
    return { login: got.user.login, expiresAt: got.expiresAt };
  }
  throw new Error('login: the sign-in was not allowed in time — run mosetta login again');
}
