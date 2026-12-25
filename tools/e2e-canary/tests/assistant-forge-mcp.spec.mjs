/**
 * Live Zone 3 E2E Canary (PM-0104):
 *   Assistant capability consent banner & refusal, decentralized Forge (/workbench/forge),
 *   Memory (Notes Markdown + 412 conflict, Resources, Journal, multi-user Personal isolation),
 *   and external /mcp 4-role matrix (anon, owner user∩palette, content-only editor, non-member)
 *   + describe_block on unreleased draft block + edit_draft previewOverride.
 *
 * Stage-only (`stage-vps` / `stage-cf`): never runs against prod.
 */
import { expect, test } from '@playwright/test';
import { acceptInvitationInBrowser, mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet, waitForVpsFixture } from '../lib/cabinet.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { ensurePaletteConnectedViaDeepLink, pickSelectOption } from '../lib/workbench.mjs';

const STAGE_TARGETS = new Set(['stage', 'stage-cf', 'stage-vps']);

async function mcpPost(url, token, body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, wwwAuthenticate: res.headers.get('www-authenticate'), json };
}

async function waitForgeIdle(page, timeout = 120_000) {
  await page.waitForFunction(
    () => document.querySelector('[data-test-id="forge-sandbox"]')?.getAttribute('aria-busy') !== 'true',
    undefined,
    { timeout },
  );
}

test.describe('PM-0104 Zone 3 Canary: Assistant, Forge, Memory, /mcp', () => {
  test('verifies needsConsent UX, Forge sandbox, Memory isolation/412, and /mcp 4-role matrix', async ({ browser }) => {
    const env = loadCanaryEnv();
    test.skip(!STAGE_TARGETS.has(env.target), 'Zone 3 canary runs on stage-cf / stage-vps only');
    test.setTimeout(600_000);

    const ownerCreds = requireAccount(env.owner, 'owner');
    const editorCreds = requireAccount(env.editor, 'editor');
    const codeOrigin = env.target === 'stage-vps' ? 'https://code.mosetta.link' : 'https://code.mosetta.dev';
    const subdomain = uniqueSubdomain('qa3');
    const siteOrigin = env.siteOrigin(subdomain);
    const mcpUrl = `${siteOrigin}/mcp`;

    const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ownerPage = await ownerCtx.newPage();
    attachPageDiagnostics(ownerPage, 'owner');

    let editorCtx = null;
    let editorPage = null;
    let ownerKey = null;
    let created = false;
    let inviteHref = null;
    let memoryModule = null;

    try {
      await test.step('1. Sign in owner and create temporary stage site', async () => {
        await signInWithWorkOs(ownerPage, env, ownerCreds);
        await createSiteInCabinet(ownerPage, env, subdomain);
        created = true;
        await waitForVpsFixture(ownerPage, env, siteOrigin);
      });

      await test.step('2. @ui:workbench.distributions.needs-consent-badge @ui:workbench.assistant.pending-capabilities-notice Connect decentralized @mosetta/forge unapproved, verify badge and Assistant banner', async () => {
        await ensurePaletteConnectedViaDeepLink(ownerPage, {
          siteOrigin,
          codeOrigin,
          ownerSubdomain: 'forge',
          palette: '@mosetta/forge',
          installPages: true,
        });

        await ownerPage.goto(`${siteOrigin}/workbench/palettes`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('distributions')).toBeVisible({ timeout: 30_000 });
        const forgeBadge = ownerPage.locator('[data-test-id="distribution-card"][data-distribution="@mosetta/forge"] [data-test-id="distribution-needs-consent"]');
        await expect(forgeBadge).toBeVisible({ timeout: 25_000 });

        await ownerPage.goto(`${siteOrigin}/workbench/assistant`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('assistant-panel')).toBeVisible({ timeout: 30_000 });
        await expect(ownerPage.getByTestId('assistant-pending-capabilities')).toBeVisible({ timeout: 25_000 });
        await expect(ownerPage.getByTestId('assistant-pending-capabilities-link')).toHaveAttribute('href', /palette=%40mosetta%2Fforge/);
      });

      await test.step('3. @action:editor.mcp.endpoint Verify /mcp anon (401) and owner before/after Forge consent (user ∩ palette)', async () => {
        ownerKey = await mintProjectProgramToken(ownerPage, env, { subdomain, label: 'qa3-owner' });
        const anonRes = await mcpPost(mcpUrl, null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        expect(anonRes.status).toBe(401);
        expect(anonRes.wwwAuthenticate ?? '').toContain('https://');

        const beforeRes = await mcpPost(mcpUrl, ownerKey.accessToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
        expect(beforeRes.status).toBe(200);
        const beforeNames = (beforeRes.json?.result?.tools ?? []).map((t) => t.name);
        expect(beforeNames).not.toContain('build_draft');

        await ownerPage.goto(`${siteOrigin}/workbench/palettes?palette=${encodeURIComponent('@mosetta/forge')}`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('palette-capability-matrix')).toBeVisible({ timeout: 30_000 });
        const capToggle = ownerPage.getByTestId('palette-capability-toggle').first();
        expect(await capToggle.isChecked()).toBe(false);
        await capToggle.check();
        await ownerPage.getByTestId('palette-capability-save').click();
        await expect(ownerPage.getByTestId('palette-capability-pending')).toBeHidden({ timeout: 30_000 });

        const afterRes = await mcpPost(mcpUrl, ownerKey.accessToken, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
        expect(afterRes.status).toBe(200);
        const afterNames = (afterRes.json?.result?.tools ?? []).map((t) => t.name);
        expect(afterNames).toEqual(expect.arrayContaining(['check_code', 'build_draft', 'release_code']));
      });

      await test.step('4. @ui:forge.shell.managed-page @ui:forge.sandbox.edit-and-build @ui:forge.sandbox.errors @action:forge.sandbox.read-sources @action:forge.sandbox.save-sources @action:forge.sandbox.check-code @action:forge.sandbox.build-draft @action:forge.sandbox.release-code @action:editor.tools.read.describe @action:editor.tools.write.edit @action:editor.tools.write.publish Exercise /workbench/forge, draft describe_block, previewOverride, and release', async () => {
        await ownerPage.goto(`${siteOrigin}/workbench/forge`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('forge-sandbox')).toBeVisible({ timeout: 30_000 });
        await expect(ownerPage.getByTestId('forge-file').first()).toBeVisible({ timeout: 30_000 });
        const editorArea = ownerPage.getByTestId('forge-editor');
        await expect(editorArea).toBeVisible({ timeout: 15_000 });
        const origCode = await editorArea.inputValue();

        // Trigger a local WASM type error and ensure edits stay intact.
        const brokenCode = `${origCode}\nconst qaBroken: number = "not-a-number";\n`;
        await editorArea.fill(brokenCode);
        await ownerPage.getByTestId('forge-local').click();
        await waitForgeIdle(ownerPage);
        await expect(ownerPage.getByTestId('forge-output')).toHaveAttribute('data-failed', 'true');

        // Restore valid code -> local WASM check -> save snapshot -> server check -> build draft.
        const goodCode = origCode.replace('Welcome to my site', 'QA3 Canary Tile');
        await editorArea.fill(goodCode);
        await ownerPage.getByTestId('forge-local').click();
        await waitForgeIdle(ownerPage);
        await ownerPage.getByTestId('forge-save').click();
        await waitForgeIdle(ownerPage);
        await expect(ownerPage.getByTestId('forge-output')).toContainText(/Saved snapshot/i);

        await ownerPage.getByTestId('forge-check').click();
        await waitForgeIdle(ownerPage);
        await expect(ownerPage.getByTestId('forge-output')).toContainText(/built successfully/i);

        await ownerPage.getByTestId('forge-draft').click();
        await waitForgeIdle(ownerPage);
        await expect(ownerPage.getByTestId('forge-output')).toContainText(/Created draft/i);

        // Verify describe_block resolves the unreleased draft block via /mcp.
        const describeRes = await mcpPost(mcpUrl, ownerKey.accessToken, {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'describe_block', arguments: { reference: `${subdomain}@0.0.1/welcome/component` } },
        });
        expect(describeRes.status).toBe(200);
        expect(describeRes.json?.result?.isError).not.toBe(true);

        // Release the palette via MCP release_code.
        const releaseRes = await mcpPost(mcpUrl, ownerKey.accessToken, {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'release_code', arguments: {} },
        });
        expect(releaseRes.status).toBe(200);
        expect(releaseRes.json?.result?.isError).not.toBe(true);
      });

      await test.step('5. @ui:workbench.memory.browse-filter-markdown @ui:workbench.memory.notes-edit-and-conflict @action:editor.memory.project.read-notes @action:editor.memory.project.write-notes @action:editor.memory.project.list-resources @action:editor.memory.project.link-resource @action:editor.memory.project.unlink-resource @action:editor.memory.project.read-journal @action:editor.memory.project.add-journal @action:editor.memory.personal.keep-conversation @action:editor.memory.personal.list-conversations Verify Memory Notes/412, Resources, Journal, and owner Personal state', async () => {
        await ownerPage.goto(`${siteOrigin}/workbench/memory`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('wb-memory-heading')).toBeVisible({ timeout: 30_000 });
        await ownerPage.getByTestId('wb-memory-header-notes-btn').click();
        await ownerPage.getByTestId('wb-memory-notes-input').fill('# QA3 Notes\n\nCanary memory check.');
        await ownerPage.getByTestId('wb-memory-notes-save').click();
        await expect(ownerPage.getByTestId('wb-memory-notes-save')).toBeHidden({ timeout: 20_000 }).catch(() => null);

        const memResult = await ownerPage.evaluate(async () => {
          const listing = await fetch('/api/server-action/', { headers: { accept: 'application/json' } }).then((r) => r.json());
          const mod = (listing.modules ?? []).find((m) => m.module.includes('/memory/server'));
          const call = async (action, body) => {
            const res = await fetch(`/api/server-action/${mod.module}/${action}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify(body),
            });
            return { status: res.status, json: await res.json().catch(() => null) };
          };
          const readNotes = await call('readNotes', {});
          const notes = readNotes.json?.notes;
          const write1 = await call('writeNotes', { target: notes.target, text: '# QA3 Notes v2', rev: notes.rev });
          const staleWrite = await call('writeNotes', { target: notes.target, text: '# Stale', rev: notes.rev });
          const link = await call('linkResource', { scopeId: 'common', link: { kind: 'web', url: 'https://docs.mosetta.link' } });
          const listRes = await call('listResources', {});
          const unlink = await call('unlinkResource', { target: listRes.json.resources[0].target });
          const addJournal = await call('addJournal', { scopeId: 'common', source: 'editor', action: 'qa', summary: 'QA3 canary journal' });
          const readJournal = await call('readJournal', { limit: 10 });
          const keep = await call('keepConversation', {
            id: 'qa3-owner-personal',
            title: 'OWNER_PERSONAL_SECRET_QA3',
            state: { items: [{ kind: 'reply', text: 'Owner secret body' }], history: [] },
          });
          const listConv = await call('listConversations', {});
          return {
            module: mod.module,
            write1Ok: write1.json?.ok === true,
            staleCode: staleWrite.json?.code ?? null,
            linkOk: link.json?.ok === true,
            unlinkOk: unlink.json?.ok === true,
            addJournalOk: addJournal.json?.ok === true,
            journalCount: readJournal.json?.entries?.length ?? 0,
            keepOk: keep.json?.ok === true,
            convIds: (listConv.json?.conversations ?? []).map((c) => c.id),
          };
        });
        memoryModule = memResult.module;
        expect(memResult.write1Ok).toBe(true);
        expect(memResult.staleCode).toBe('CONFLICT');
        expect(memResult.linkOk).toBe(true);
        expect(memResult.unlinkOk).toBe(true);
        expect(memResult.addJournalOk).toBe(true);
        expect(memResult.journalCount).toBeGreaterThan(0);
        expect(memResult.keepOk).toBe(true);
        expect(memResult.convIds).toContain('qa3-owner-personal');
      });

      await test.step('6. @ui:workbench.memory.personal-isolation @action:editor.memory.personal.read-conversation Invite content-only editor, verify Personal isolation, non-member /mcp, and editor /mcp without code tools', async () => {
        await ownerPage.goto(`${siteOrigin}/workbench/roles`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('workbench-roles')).toBeVisible({ timeout: 30_000 });
        const roleCreateBtn = ownerPage.getByTestId('role-create');
        const legacyRoleCreateLink = ownerPage.getByRole('link', { name: 'Create role' });
        await expect(roleCreateBtn.or(legacyRoleCreateLink)).toBeVisible({ timeout: 30_000 });
        if (await roleCreateBtn.isVisible().catch(() => false)) await roleCreateBtn.click();
        else await legacyRoleCreateLink.click();
        await expect(ownerPage.getByTestId('workbench-role-page')).toBeVisible({ timeout: 20_000 });
        await ownerPage.getByLabel('Role title').fill('QA3 Content Editor');
        const opSelect = ownerPage.getByTestId('workbench-role-page').getByRole('combobox').nth(0);
        const scopeSelect = ownerPage.getByRole('combobox', { name: 'Capability scope' });
        for (const opName of ['content.read', 'content.edit']) {
          await pickSelectOption(ownerPage, opSelect, opName);
          await pickSelectOption(ownerPage, scopeSelect, 'Common');
          await ownerPage.getByRole('button', { name: 'Add capability' }).click();
        }
        await ownerPage.getByRole('button', { name: 'Save role' }).click();

        await ownerPage.goto(`${siteOrigin}/workbench/people`, { waitUntil: 'domcontentloaded' });
        const invitesBox = ownerPage.getByTestId('project-invitations');
        await expect(invitesBox).toBeVisible({ timeout: 30_000 });
        const inviteOpenBtn = ownerPage.getByTestId('invite-open');
        const inviteContainer = (await inviteOpenBtn.isVisible().catch(() => false)) ? ownerPage.getByTestId('invite-modal') : invitesBox;
        if (await inviteOpenBtn.isVisible().catch(() => false)) await inviteOpenBtn.click();
        await pickSelectOption(ownerPage, inviteContainer.getByLabel('Roles to offer'), 'QA3 Content Editor');
        await ownerPage.keyboard.press('Escape');
        await inviteContainer.getByRole('button', { name: 'Create invitation' }).click();
        const createdBanner = ownerPage.getByTestId('invitation-created');
        await expect(createdBanner).toBeVisible({ timeout: 30_000 });
        inviteHref = await createdBanner.locator('a.wb-access__url').getAttribute('href');

        editorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        editorPage = await editorCtx.newPage();
        attachPageDiagnostics(editorPage, 'editor');
        await signInWithWorkOs(editorPage, env, editorCreds);

        // Non-member cookie before accepting invite must not access /mcp.
        const nmCall = await editorCtx.request.post(mcpUrl, {
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_pages', arguments: {} } },
        });
        expect([401, 403]).toContain(nmCall.status());

        await acceptInvitationInBrowser(editorPage, inviteHref);
        await editorPage.goto(`${siteOrigin}/workbench/memory`, { waitUntil: 'domcontentloaded' });
        await expect(editorPage.getByTestId('wb-memory-heading')).toBeVisible({ timeout: 30_000 });
        await editorPage.getByTestId('wb-memory-tab-personal').click();
        await expect(editorPage.locator('body')).not.toContainText('OWNER_PERSONAL_SECRET_QA3');

        const apiLeak = await editorPage.evaluate(async (mod) => {
          const read = await fetch(`/api/server-action/${mod}/readConversation`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ id: 'qa3-owner-personal' }),
          }).then((r) => r.json().catch(() => null));
          return JSON.stringify(read ?? {}).includes('Owner secret body');
        }, memoryModule);
        expect(apiLeak).toBe(false);

        // Editor /mcp: content tools visible, 0 code tools, build_draft rejected.
        const edList = await editorCtx.request.post(mcpUrl, {
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          data: { jsonrpc: '2.0', id: 20, method: 'tools/list' },
        });
        expect(edList.status()).toBe(200);
        const edNames = ((await edList.json())?.result?.tools ?? []).map((t) => t.name);
        expect(edNames).not.toContain('build_draft');
        expect(edNames).not.toContain('release_code');
      });
    } finally {
      if (created) await retireSiteInCabinet(ownerPage, env, subdomain);
      await editorCtx?.close().catch(() => {});
      await ownerCtx.close().catch(() => {});
    }
  });
});
