#!/usr/bin/env node
/**
 * Interactive helper to capture 30-day Mosetta browser sessions (storageState)
 * for Owner and Editor test accounts in a visible Chromium window, where the
 * human operator completes WorkOS sign-in and any Turnstile verification directly.
 *
 * Usage:
 *   E2E_TARGET=prod pnpm run auth:capture
 *   E2E_TARGET=stage pnpm run auth:capture -- --role owner
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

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
const platformOrigin = `https://platform.${platformDomain}`;
const authOrigin = `https://auth.${platformDomain}`;

const onlyRole = argValue('--role');
const roles = onlyRole ? [onlyRole.trim().toLowerCase()] : ['owner', 'editor'];
const authDir = path.join(CANARY_ROOT, '.auth');
fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

const browser = await chromium.launch({ headless: false });

try {
  for (const role of roles) {
    console.log(`\n=== Capturing ${target} session for ${role.toUpperCase()} ===`);
    console.log(`A browser window will open at ${platformOrigin}.`);
    console.log(`Please sign in as the ${role.toUpperCase()} test account (completing WorkOS / Turnstile yourself).`);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    await page.goto(`${platformOrigin}/`, { waitUntil: 'domcontentloaded' });

    const signInLink = page.getByRole('link', { name: 'Sign in', exact: true });
    if (await signInLink.isVisible({ timeout: 10_000 }).catch(() => false)) {
      await signInLink.click();
    }

    // Wait up to 5 minutes for the human to finish WorkOS sign-in and land signed-in on Cabinet Home.
    await page.waitForSelector('.cab-who:not(.cab-who--skeleton)', { state: 'visible', timeout: 5 * 60 * 1000 });
    const loginName = (await page.locator('.cab-who__login').innerText().catch(() => role)).trim();

    // Verify the global 30-day session cookie on auth.mosetta.* is also active.
    await page.goto(`${authOrigin}/account`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('form[action="/account/program/start"]', { state: 'visible', timeout: 30_000 });

    const fullState = await context.storageState();
    // Keep only Mosetta platform/auth cookies so third-party IdP cookies are never persisted.
    const filteredState = {
      cookies: fullState.cookies.filter((c) => c.domain.endsWith(platformDomain)),
      origins: fullState.origins.filter((o) => o.origin.endsWith(platformDomain)),
    };

    const outPath = path.join(authDir, `${target}-${role}.json`);
    fs.writeFileSync(outPath, JSON.stringify(filteredState, null, 2), { mode: 0o600 });
    console.log(`Saved ${role.toUpperCase()} (${loginName}) session -> ${path.relative(CANARY_ROOT, outPath)} (${filteredState.cookies.length} Mosetta cookies)`);
    await context.close();
  }

  console.log('\nDone! Local canary runs will now pick up .auth/ automatically.');
  console.log('To upload these sessions to GitHub Actions Secrets (macOS, copies without printing):');
  for (const role of roles) {
    const secretName = `E2E_${role.toUpperCase()}_STORAGE_B64`;
    const rel = `.auth/${target}-${role}.json`;
    console.log(`  base64 -i tools/e2e-canary/${rel} | tr -d '\\n' | pbcopy   # -> GitHub Secret ${secretName}`);
  }
} finally {
  await browser.close();
}
