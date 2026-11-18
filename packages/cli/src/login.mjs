/**
 * @doc mosetta login
 *
 * Connect this CLI to Root with a short device code and explicit program consent. Tokens are
 * refreshed once under a cross-process lock; an unknown rotation requires a new login.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { credentialPath, forgetCredential, withCredentialLock, writeCredential } from './oauthCredentials.mjs';
import { currentToken, deviceLogin, discover, originOf } from './oauthClient.mjs';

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
  if (chosen.authOrigins !== undefined && (!Array.isArray(chosen.authOrigins) || chosen.authOrigins.length > 16
    || chosen.authOrigins.some((origin) => originOf(origin) !== origin))) throw new Error('login: publish target.authOrigins must list exact HTTPS origins');
  return chosen;
}

/** where the CLI keeps what is the person's: `$MOSETTA_CONFIG_DIR`, or `~/.config/mosetta` */
export function configDir(env = process.env) {
  if (env.MOSETTA_CONFIG_DIR) return env.MOSETTA_CONFIG_DIR;
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'mosetta');
}

export const installationOf = originOf;

/** A current pass from the environment or the new OAuth store; legacy credential files are ignored. */
export async function tokenFor(cabinet, { env = process.env, dir = configDir(env), now = () => Date.now(), fetchImpl = fetch,
  destination = cabinet, lockOptions } = {}) {
  const clock = typeof now === 'function' ? now : () => now.getTime();
  return currentToken(cabinet, { env, dir, now: clock, fetchImpl, destination, lockOptions });
}

export function forget(cabinet, { dir = configDir() } = {}) {
  return forgetCredential(credentialPath(dir, installationOf(cabinet)));
}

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

export async function login(cabinet, { label = `Mosetta CLI on ${os.hostname()}`, fetchImpl = fetch, sleep = pause,
  open = openInBrowser, log = (line) => console.log(line), dir = configDir(), now = () => Date.now(), api = '', authOrigins = /** @type {string[]} */ ([]), allowOrigins = /** @type {string[]} */ ([]) } = {}) {
  const metadata = await discover(cabinet, fetchImpl);
  const destinations = [...new Set([metadata.installation, ...(api ? [originOf(api)] : []), ...authOrigins.map(originOf), ...allowOrigins.map(originOf)])];
  log('Allowed destinations: ' + destinations.join(', '));
  const record = await deviceLogin(metadata, { label, fetchImpl, log, open, sleep, now,
    destinations });
  const file = credentialPath(dir, metadata.installation);
  await withCredentialLock(file, () => writeCredential(file, record));
  log(`Connected to ${metadata.issuer}. This program connection ends on ${new Date(record.sessionExpiresAt).toISOString().slice(0, 10)}.`);
  log(`Manage or revoke this connection at ${metadata.issuer}/account`);
  return { issuer: metadata.issuer, expiresAt: new Date(record.sessionExpiresAt).toISOString() };
}
