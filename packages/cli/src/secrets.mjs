/**
 * @doc mosetta secret
 *
 * `mosetta secret put <NAME> [--site <address>] [--tile <name> | --scope <path>] [--setting]` — a
 * site's secret or setting set from the command line, as the site's **Secrets** tab sets it. The
 * value comes from standard input and never from an argument — `mosetta secret put D1_TOKEN <
 * token.txt`, or a pipe — so it is in no shell history and no process list. By default the value
 * is a secret, sealed on the way in and never shown again; `--setting` keeps it a plain setting,
 * shown as it is. It is given to the site's own tiles (`/<pkg>` — the `name` of `package.json`, else
 * the site's name), to one of them with
 * `--tile <name>` (`/<pkg>/<tile>`), or to the scope `--scope` names (`/` — every tile palette of
 * the site). `mosetta secret list` shows what is set — a secret's value never comes back — and
 * `mosetta secret remove <NAME>` removes the one of the same scope. The site is `--site <address>`
 * (the part before the platform's domain), else `targets.<target>.project` or the package name in `--root`;
 * the installation is `--cabinet` or `.mosetta/publish.json`; who sets is the token
 * {@link login|mosetta login} keeps (or `MOSETTA_TOKEN`), and only the site's owner may.
 */

/**
 * @howto Set a secret without seeing it
 *
 * ```sh
 * mosetta secret put REGISTRY_TOKEN --site cabinet --scope /cabinet < ~/.config/mosetta/registry-token
 * ```
 *
 * The file's bytes go to the platform, where the value is sealed under the platform's root key;
 * one trailing line break is dropped, nothing else is touched. Whoever runs the command — a
 * person, a script, an assistant — never has to read the value.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isValidPackageName, parsePackageName } from '@mosetta/runtime/naming';
import { installationOf, publishTargetOf, tokenFor } from './login.mjs';

// `mosetta secret`: a site's secrets and settings from the command line, through the cabinet to the
// site's own host (`/__mosetta__/sites/<name>/secrets`) with the token `mosetta login` kept — the
// host seals them and decides who may set them. The value is read from standard input alone —
// `< file`, a pipe — and never taken from an argument: a value on the command line is in the
// shell's history and the process list. The installation's front door may send the call on to
// the cabinet's own host (308): it is followed within the installation's domain only, the token
// going along; anywhere else the call stops.

const BOOLEAN_FLAGS = new Set(['--setting', '--local']);
const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

function writeLocalSecrets(filePath, store) {
  const dirPath = path.dirname(filePath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmpPath); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  }
}

/** `secret <put|list|remove> [NAME] [--flag value] [--setting]` — the words of the command, by name */
export function secretArgsOf(args) {
  const positional = [];
  const named = {};
  for (let i = 1; i < args.length; i += 1) {
    const word = args[i];
    if (!word.startsWith('--')) {
      positional.push(word);
      continue;
    }
    if (BOOLEAN_FLAGS.has(word)) {
      named[word.slice(2)] = true;
      continue;
    }
    named[word.slice(2)] = args[i + 1];
    i += 1;
  }
  return { sub: positional[0] ?? null, name: positional[1] ?? null, ...named };
}

/**
 * The value: standard input whole, one trailing line break dropped — never an argument.
 * @param {import('node:stream').Readable & { isTTY?: boolean }} stdin
 */
export async function valueFromStdin(stdin = process.stdin) {
  if (stdin.isTTY) throw new Error('secret: the value comes from standard input — mosetta secret put NAME < file — never from an argument');
  const chunks = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  if (!value) throw new Error('secret: standard input held no value');
  return value;
}

/** the package name of the app at `root`, if any */
function packageNameOf(root) {
  try {
    const name = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))?.name ?? null;
    return typeof name === 'string' && isValidPackageName(name) ? name : null;
  } catch {
    return null;
  }
}

/** Only destinations recorded by an explicit login may receive a forwarded credential. */
function within(location, origin, destinations) {
  const to = new URL(location, origin);
  return !to.username && !to.password && (to.origin === new URL(origin).origin || destinations.includes(to.origin));
}

/** Follow only exact recorded origins, never a subdomain guess or a new repository setting. */
async function callOf(fetchImpl, origin, url, init, destinations) {
  let at = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const res = await fetchImpl(at, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if ((res.status !== 307 && res.status !== 308) || !location) return res;
    if (!within(location, origin, destinations)) throw new Error(`secret: ${origin} sends the call outside its pinned destinations (${new URL(location, at).host}) — not followed`);
    at = new URL(location, at).href;
  }
  throw new Error(`secret: ${origin} keeps sending the call on`);
}

/** the answer's body, or the failure it tells */
async function answerOf(res) {
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch { /* not JSON — told below as text */ }
  if (!res.ok) {
    const error = body?.error;
    const said = error ? ` ${error.code}${error.message ? ` — ${error.message}` : ''}` : text ? ` ${text.slice(0, 200)}` : '';
    throw new Error(`secret: ${res.status}${said}`);
  }
  return body;
}

/**
 * The command: `put` (the value on standard input), `list`, or `remove`, on the site named or the
 * one the app at `root` belongs to, as the token the CLI holds for the installation.
 * @param {string} root the app's folder — its `package.json` and `.mosetta/publish.json` name the package and site
 * @param {{
 *   sub?: string | null, name?: string | null, site?: string, tile?: string, scope?: string, setting?: boolean,
 *   local?: boolean, target?: string, cabinet?: string, fetchImpl?: typeof fetch,
 *   stdin?: import('node:stream').Readable & { isTTY?: boolean }, env?: NodeJS.ProcessEnv, dir?: string,
 * }} [options]
 */
export async function secretCommand(root, {
  sub,
  name,
  site,
  tile,
  scope,
  setting = false,
  local = false,
  target = 'default',
  cabinet,
  fetchImpl = fetch,
  stdin = process.stdin,
  env = process.env,
  dir,
} = {}) {
  if (sub !== 'put' && sub !== 'list' && sub !== 'remove') throw new Error('secret: put <NAME> (the value on standard input), list, or remove <NAME>');
  if (sub !== 'list' && !name) throw new Error(`secret: ${sub} needs the NAME — UPPER_SNAKE_CASE`);
  if (tile && scope) throw new Error('secret: --tile or --scope, not both');

  if (local) {
    if (sub !== 'list' && !NAME_RE.test(name)) {
      throw new Error(`secret: invalid NAME "${name}" — use UPPER_SNAKE_CASE (1-64 chars, starting with A-Z)`);
    }
    const filePath = path.join(root, '.mosetta', 'secrets.json');
    const pkgName = packageNameOf(root) ?? site ?? null;
    let given;
    if (scope) {
      given = scope;
    } else if (tile) {
      if (!pkgName) throw new Error('secret: --tile needs package.json "name" or --site <name> (or pass --scope /<pkg>/<tile>)');
      given = `/${pkgName}/${tile}`;
    } else {
      given = pkgName ? `/${pkgName}` : '/';
    }

    let existed = false;
    let store = {};
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      existed = true;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`secret: ${filePath} must contain a JSON object`);
      }
      store = parsed;
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        if (err instanceof Error && err.message.startsWith('secret:')) throw err;
        throw new Error(`secret: invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (sub === 'put') {
      const value = await valueFromStdin(stdin);
      if (!store[given] || typeof store[given] !== 'object' || Array.isArray(store[given])) {
        store[given] = {};
      }
      store[given][name] = value;
      writeLocalSecrets(filePath, store);
    } else if (sub === 'remove') {
      let changed = false;
      if (store[given] && typeof store[given] === 'object' && !Array.isArray(store[given]) && Object.prototype.hasOwnProperty.call(store[given], name)) {
        delete store[given][name];
        if (Object.keys(store[given]).length === 0) {
          delete store[given];
        }
        changed = true;
      }
      if (changed || existed) {
        writeLocalSecrets(filePath, store);
      }
    }

    const secrets = [];
    for (const scopeKey of Object.keys(store).sort()) {
      const entries = store[scopeKey];
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
      for (const keyName of Object.keys(entries).sort()) {
        secrets.push({ scope: scopeKey, name: keyName, secret: true });
      }
    }

    return {
      sub,
      site: 'local (.mosetta/secrets.json)',
      local: true,
      ...(sub === 'list' ? {} : { scope: given, name, ...(sub === 'put' ? { secret: true } : {}) }),
      secrets,
    };
  }

  const where = publishTargetOf(root, target, { cabinet });
  const origin = installationOf(where.cabinet);
  const held = await tokenFor(origin, { env, fetchImpl, destination: origin, ...(dir ? { dir } : {}) });
  if (!held) throw new Error(`secret: not signed in to ${origin} — mosetta login${cabinet ? ` --cabinet ${cabinet}` : target === 'default' ? '' : ` --target ${target}`}`);
  const pkgName = packageNameOf(root);
  const parsedPkg = pkgName ? parsePackageName(pkgName) : null;
  const subdomain = site ?? where.project ?? where.site ?? parsedPkg?.name ?? null;
  if (!subdomain) throw new Error('secret: which site? --site <its address> — or link a project in .mosetta/publish.json');

  const call = (url, init = {}) => callOf(fetchImpl, origin, url, { ...init, headers: { authorization: `Bearer ${held.token}`, ...(init.headers ?? {}) } }, held.destinations);
  // the site's own host answers — it seals the secrets and decides who may set them; the cabinet
  // forwards the selected access through its private installation transport
  const at = `${origin}/__mosetta__/sites/${encodeURIComponent(subdomain)}/secrets`;
  // its own code's scope: the package's name — the app's here, else the site's name (--scope for another)
  const namespace = pkgName ?? subdomain;
  const given = scope ?? (tile ? `/${namespace}/${tile}` : `/${namespace}`);
  const withBody = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let answer;
  if (sub === 'list') answer = await answerOf(await call(at));
  else if (sub === 'remove') answer = await answerOf(await call(at, withBody('DELETE', { scope: given, name })));
  else answer = await answerOf(await call(at, withBody('PUT', { scope: given, name, value: await valueFromStdin(stdin), secret: !setting })));
  return {
    sub,
    site: subdomain,
    ...(sub === 'list' ? {} : { scope: given, name, ...(sub === 'put' ? { secret: !setting } : {}) }),
    secrets: answer?.secrets ?? [],
  };
}

/**
 * What the command did, and what the site holds now — a line each; a secret's value is never among them.
 * @param {{ sub: string, site: string, scope?: string, name?: string | null, secret?: boolean, secrets: { scope: string, name: string, secret: boolean, value?: string }[] }} done
 */
export function secretLinesOf(done) {
  const lines = [];
  if (done.sub === 'put') lines.push(`${done.secret ? 'secret' : 'setting'} ${done.name} set for ${done.site} at ${done.scope}`);
  if (done.sub === 'remove') lines.push(`${done.name} removed from ${done.site} at ${done.scope}`);
  if (!done.secrets.length) lines.push(`${done.site} holds no secrets or settings`);
  for (const s of done.secrets) lines.push(`${s.scope}  ${s.name}  ${s.secret ? '(secret)' : `= ${s.value}`}`);
  return lines;
}
