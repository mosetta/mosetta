#!/usr/bin/env node
/**
 * Build Playwright storageState files (.auth/<target>-{owner,editor}.json) from
 * the `__Host-mosetta-session` cookie captured in a regular browser on auth.mosetta.{org,dev}.
 *
 * Avoids running interactive WorkOS/Turnstile inside Playwright Chromium.
 * Verifies each cookie live against `GET https://auth.mosetta.org/account` (or `.dev`) before saving.
 *
 * Usage:
 *   E2E_TARGET=prod node scripts/saveCookie.mjs
 *   E2E_TARGET=prod node scripts/saveCookie.mjs --role owner
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const CANARY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};

const target = (argValue('--target') ?? process.env.E2E_TARGET ?? 'prod').trim().toLowerCase();
if (target !== 'prod' && target !== 'stage') {
  console.error(`Unsupported target "${target}" (expected prod or stage)`);
  process.exit(1);
}
const platformDomain = target === 'prod' ? 'mosetta.org' : 'mosetta.dev';
const authHost = `auth.${platformDomain}`;
const authOrigin = `https://${authHost}`;

const onlyRole = argValue('--role');
const roles = onlyRole ? [onlyRole.trim().toLowerCase()] : ['owner', 'editor'];
const authDir = path.join(CANARY_ROOT, '.auth');
fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

const rl = readline.createInterface({ input, output });

try {
  console.log(`\nHow to get the cookie in regular Chrome (Incognito window):`);
  console.log(`  1. Sign in at https://platform.${platformDomain}/ as the test user`);
  console.log(`  2. Open ${authOrigin}/account`);
  console.log(`  3. DevTools -> Application -> Cookies -> ${authOrigin} -> copy value of "__Host-mosetta-session"\n`);

  for (const role of roles) {
    const raw = (await rl.question(`Paste __Host-mosetta-session for ${role.toUpperCase()} (${target}): `)).trim();
    const value = raw.replace(/^__Host-mosetta-session=/, '').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
      throw new Error(`Invalid cookie format for ${role}: expected 43 base64url characters (got length ${value.length})`);
    }

    // Verify the cookie live against auth.mosetta.*/account before writing to disk.
    const check = await fetch(`${authOrigin}/account`, {
      headers: { cookie: `__Host-mosetta-session=${value}` },
      redirect: 'manual',
    });
    if (check.status !== 200) {
      throw new Error(`Cookie verification failed for ${role} at ${authOrigin}/account: HTTP ${check.status}`);
    }
    const html = await check.text();
    const whoMatch = html.match(/<p class="lead">[\s\S]*?<strong>([^<]+)<\/strong>/i);
    const who = whoMatch ? whoMatch[1].trim() : role;

    const state = {
      cookies: [
        {
          name: '__Host-mosetta-session',
          value,
          domain: authHost,
          path: '/',
          expires: Math.floor(Date.now() / 1000) + 365 * 86400,
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
      ],
      origins: [],
    };

    const outPath = path.join(authDir, `${target}-${role}.json`);
    fs.writeFileSync(outPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    console.log(`Verified & saved ${role.toUpperCase()} (${who}) -> ${path.relative(CANARY_ROOT, outPath)}\n`);
  }

  console.log('Done! Local canary runs will now reuse these sessions automatically.');
  console.log('To copy into GitHub Actions Secrets (macOS, copies without printing):');
  for (const role of roles) {
    const secretName = `E2E_${role.toUpperCase()}_STORAGE_B64`;
    console.log(`  base64 -i tools/e2e-canary/.auth/${target}-${role}.json | tr -d '\\n' | pbcopy   # -> ${secretName}`);
  }
} finally {
  rl.close();
}
