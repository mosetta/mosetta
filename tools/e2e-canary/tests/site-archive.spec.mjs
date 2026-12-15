import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { gunzip, parseTar } from '../../../packages/tar/src/tar.mjs';
import { mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet } from '../lib/cabinet.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { createMcpClient } from '../lib/mcp.mjs';
import { configureArchiveSource, memoryModule, publishRestoredArchiveDraft, seedSiteArchive, verifyArchiveMetadata, verifyArchivePages } from '../lib/siteArchive.mjs';

const EXPORT_ATTEMPTS = 10;
const initialize = {
  protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'site-archive-canary', version: '1.0.0' },
};

const exportPage = (env, name) => `${env.platformOrigin}/sites/${name}/export`;
const archiveEndpoint = (env, name, action) => `${env.platformOrigin}/__mosetta__/sites/${name}/site-${action}`;

async function checkArchive(path, subdomain) {
  const bytes = await readFile(path);
  const entries = parseTar(await gunzip(bytes));
  const files = new Map(entries.map(({ name, data }) => [name, data]));
  expect(files.size, 'archive contains no duplicate paths').toBe(entries.length);
  const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json')));
  expect(manifest).toMatchObject({ format: 'mosetta-site-v2', subdomain, hasEditorState: true });
  expect(files.size).toBe(manifest.files.length + 1);
  expect(files.has('registry/site.json')).toBe(true);
  expect(manifest.files.some((file) => file.path.startsWith('media/'))).toBe(true);
  for (const file of manifest.files) {
    const data = files.get(file.path);
    expect(data?.byteLength, file.path).toBe(file.bytes);
    expect(createHash('sha256').update(data).digest('hex'), file.path).toBe(file.sha256);
  }
  return bytes.length;
}

async function clickArchiveDownload(page, control, endpoint) {
  const context = page.context();
  const { promise: rejected, reject: rejectExport } = Promise.withResolvers();
  const reportFailure = async (response) => {
    if (response.url() !== endpoint || response.status() < 400) return;
    const detail = await response.text().catch(() => '');
    rejectExport(new Error(`Archive export HTTP ${response.status()}: ${detail.slice(0, 300)}`));
  };
  context.on('response', reportFailure);
  try {
    const [download] = await Promise.all([
      Promise.race([page.waitForEvent('download', { timeout: 120_000 }), rejected]),
      control.click({ noWaitAfter: true }),
    ]);
    return download;
  } finally {
    context.off('response', reportFailure);
  }
}

async function downloadArchives(page, env, name, testInfo) {
  await page.goto(exportPage(env, name));
  const control = page.getByTestId('site-export-button');
  const endpoint = archiveEndpoint(env, name, 'export');
  await expect(control).toBeVisible();
  await expect(page.getByTestId('site-portability')).toContainText(/secrets[^.]+excluded/i);
  const background = await page.context().newPage();
  let requestedAsNavigation;
  try {
    await page.bringToFront();
    // Move focus before the real HTTP request receives response headers, independent of server speed.
    await page.context().route(endpoint, async (route) => {
      requestedAsNavigation = route.request().isNavigationRequest();
      await background.bringToFront();
      await route.continue();
    }, { times: 1 });
    const timings = [];
    const selectedArchive = testInfo.outputPath(`${name}.mosetta-site.tar.gz`);
    for (let attempt = 0; attempt < EXPORT_ATTEMPTS; attempt++) {
      const started = performance.now();
      const download = await clickArchiveDownload(page, control, endpoint);
      expect(download.url()).toBe(endpoint);
      expect(download.suggestedFilename()).toBe(`${name}.mosetta-site.tar.gz`);
      expect(await download.failure()).toBeNull();
      const path = await download.path();
      timings.push({ durationMs: Math.round(performance.now() - started), bytes: await checkArchive(path, name) });
      if (attempt === 0) {
        expect(requestedAsNavigation, 'the export request uses browser navigation').toBe(true);
        await download.saveAs(selectedArchive);
        await page.bringToFront();
      }
      await download.delete();
    }
    await testInfo.attach('Archive download times', { body: JSON.stringify(timings, null, 2), contentType: 'application/json' });
    return selectedArchive;
  } finally {
    await background.close();
  }
}

async function revokeKey(page, env, { label, accessToken }) {
  await page.goto(`${env.authOrigin}/account`, { waitUntil: 'domcontentloaded' });
  const card = page.locator('article[data-test-id="identity-account-family"][data-kind="program"]').filter({ hasText: label });
  if (!accessToken && await card.count() === 0) return;
  await expect(card).toBeVisible();
  const control = card.getByTestId('identity-account-revoke');
  if (await control.count()) await control.click();
  await expect(card).toContainText(/Revoked/i);
  if (!accessToken) return;
  await expect.poll(async () => {
    const response = await fetch(`${env.apiOrigin}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize }),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.status;
  }, { timeout: 15_000 }).toBe(401);
}

async function cleanupSite(page, env, entry) {
  const errors = [];
  if (entry.key) await revokeKey(page, env, entry.key).catch((error) => errors.push(error));
  try {
    expect(await retireSiteInCabinet(page, env, entry.name), `retire ${entry.name}`).toBe(true);
    const card = page.locator(`article.cab-card[data-project="${env.siteHost(entry.name)}"]`);
    await expect(card).toHaveCount(0);
    await expect.poll(async () => {
      const response = await fetch(env.siteOrigin(entry.name), { signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      if (response.status >= 500) throw new Error(`Retired ${entry.name} returned HTTP ${response.status}`);
      return response.status;
    }, { timeout: 15_000 }).toBe(404);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, `Cleanup failed for ${entry.name}`);
}

async function mintFixtureClient(page, env, entry) {
  entry.key = { label: `Archive canary ${entry.name}` };
  const { accessToken } = await mintProjectProgramToken(page, env, { subdomain: entry.name, label: entry.key.label });
  entry.key.accessToken = accessToken;
  await page.goto('about:blank');
  const mcp = createMcpClient(env.apiOrigin, accessToken);
  expect((await mcp.rpc('initialize', initialize)).result).toBeTruthy();
  return (name, args) => mcp.callTool(name, { site: entry.name, ...args });
}

async function establishSiteSession(page, origin) {
  await page.goto(`${origin}/workbench`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('workbench-home')).toBeVisible({ timeout: 45_000 });
  const project = await page.evaluate(async () => {
    const response = await fetch('/__mosetta__/project');
    return { status: response.status, editor: (await response.json()).editor };
  });
  expect(project).toEqual({ status: 200, editor: true });
}

async function importArchive(page, env, source, target, archive) {
  await page.goto(exportPage(env, target));
  const input = page.getByTestId('site-import-label').locator('input[type="file"]');
  const diagnostics = attachPageDiagnostics(page, 'archive import');
  const endpoint = archiveEndpoint(env, target, 'import');
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url() === endpoint && response.request().method() === 'POST', { timeout: 120_000 }),
    input.setInputFiles(archive),
  ]);
  const detail = response.ok() ? undefined : await page.getByTestId('site-portability-error')
    .innerText({ timeout: 10_000 })
    .catch(() => response.text().catch(() => undefined));
  expect(response.status(), detail?.slice(0, 400)).toBe(200);
  await expect(page.getByTestId('site-import-result')).toContainText(source);
  await expect(page.getByTestId('site-portability-error')).toHaveCount(0);
  diagnostics.assertClean('successful site import');
}

test('@ui:platform.site.archive-round-trip downloads a portable archive in the background and restores the site', async ({ browser }, testInfo) => {
  const env = loadCanaryEnv();
  test.skip(env.target === 'prod', 'The archive canary creates and retires temporary sites on staging or local only.');
  const owner = requireAccount(env.owner, 'owner');
  const source = { name: uniqueSubdomain('e2e-archive-src') };
  const target = { name: uniqueSubdomain('e2e-archive-dst') };
  const ownerContext = await browser.newContext({ storageState: owner.storageState || undefined, acceptDownloads: true });
  const publicContext = await browser.newContext();
  const page = await ownerContext.newPage();
  const publicPage = await publicContext.newPage();
  const pending = new Set();
  const errors = [];
  try {
    await signInWithWorkOs(page, env, owner);
    const modulePath = await memoryModule(env);
    const sourceOrigin = env.siteOrigin(source.name);
    const fixture = await test.step('Publish pages and prefabs with media, scoped roles and project memory', async () => {
      pending.add(source);
      await createSiteInCabinet(page, env, source.name, { retireLeftovers: false });
      await establishSiteSession(page, sourceOrigin);
      const scopeId = await configureArchiveSource(ownerContext, sourceOrigin);
      const call = await mintFixtureClient(page, env, source);
      const recorded = await seedSiteArchive(ownerContext, sourceOrigin, call, modulePath, scopeId);
      await verifyArchiveMetadata(ownerContext, sourceOrigin, call, modulePath, recorded);
      await verifyArchivePages(publicPage, sourceOrigin, recorded);
      return recorded;
    });
    const archive = await test.step('Download and validate 10 archives, the first with the Cabinet tab in the background', () => (
      downloadArchives(page, env, source.name, testInfo)
    ));
    await test.step('Revoke the source key and retire the original site before restoring', async () => {
      // The canary owner may only own one active site. This also proves the target works independently.
      await cleanupSite(page, env, source);
      pending.delete(source);
    });
    await test.step('Import in Cabinet and verify the restored site through browser and API', async () => {
      pending.add(target);
      const { origin } = await createSiteInCabinet(page, env, target.name, { retireLeftovers: false });
      await establishSiteSession(page, origin);
      await importArchive(page, env, source.name, target.name, archive);
      await establishSiteSession(page, origin);
      const call = await mintFixtureClient(page, env, target);
      await verifyArchiveMetadata(ownerContext, origin, call, modulePath, fixture);
      await publicContext.clearCookies();
      await verifyArchivePages(publicPage, origin, fixture);
      await publishRestoredArchiveDraft(publicPage, origin, call, fixture);
    });
  } catch (error) {
    errors.push(error);
  } finally {
    for (const entry of pending) {
      await cleanupSite(page, env, entry).catch((error) => errors.push(error));
    }
    await rm(testInfo.outputPath(`${source.name}.mosetta-site.tar.gz`), { force: true }).catch((error) => errors.push(error));
    await Promise.allSettled([ownerContext.close(), publicContext.close()]);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Site archive canary and cleanup errors');
});
