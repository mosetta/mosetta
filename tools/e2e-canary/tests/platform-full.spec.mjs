import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loadCanaryEnv, requireAccount, SYNTHETIC_PNG, uniqueSubdomain } from '../lib/env.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';
import { acceptInvitationInBrowser, mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet, verifyCabinetSiteSettings } from '../lib/cabinet.mjs';
import { deployCanaryPalette, verifyMcpSession } from '../lib/paletteDeploy.mjs';
import { insertFromBlockPicker, pickSelectOption, publishCurrentDraft, selectWorkbenchScope, setSiteSecretsInWorkbench, waitForCanvasReady, waitForDraftSaved } from '../lib/workbench.mjs';

test.describe('Mosetta Full Platform E2E Canary', () => {
  test('exercises cabinet, secrets, palette deploy, workbench, prefabs, media, preview, RBAC (2 users), and cleanup', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const ownerCreds = requireAccount(env.owner, 'owner');
    const editorCreds = requireAccount(env.editor, 'editor');

    const subdomain = uniqueSubdomain('e2e');
    const runTag = crypto.randomBytes(4).toString('hex');
    const sealedSecretValue = `canary-sealed-${runTag}`;
    const plainSettingValue = `canary-plain-${runTag}`;
    const siteOrigin = env.siteOrigin(subdomain);

    const ownerContext = await browser.newContext(
      ownerCreds.storageState ? { storageState: ownerCreds.storageState } : {},
    );
    const ownerPage = await ownerContext.newPage();
    const ownerDiag = attachPageDiagnostics(ownerPage, 'owner');
    // Publishing a draft deletes it while the canvas preview iframe may still be finishing its prior load.
    ownerDiag.ignorePattern('previewToken=');

    let editorContext = null;
    let siteCreated = false;

    try {
      await test.step('1. Owner signs in via WorkOS', async () => {
        await signInWithWorkOs(ownerPage, env, ownerCreds);
      });

      await test.step('2. @ui:platform.projects.create-limit-and-retire Owner creates a new site in Cabinet', async () => {
        await createSiteInCabinet(ownerPage, env, subdomain);
        siteCreated = true;
      });

      await test.step('3. @ui:platform.site.domains-and-portability Owner verifies the Cabinet settings handoffs', async () => {
        await verifyCabinetSiteSettings(ownerPage, env, subdomain);
      });

      await test.step('3b. @ui:workbench.secrets.crud-and-masking Owner configures sealed secret + plain setting in Workbench /workbench/secrets', async () => {
        const viewport = ownerPage.viewportSize();
        await ownerPage.setViewportSize({ width: 900, height: 900 });
        await setSiteSecretsInWorkbench(ownerPage, siteOrigin, [
          { name: 'CANARY_SECRET', value: sealedSecretValue, secret: true },
          { name: 'CANARY_PLAIN', value: plainSettingValue, secret: false },
        ]);
        const row = ownerPage.getByTestId('site-secret').and(ownerPage.locator('[data-name="CANARY_PLAIN"]'));
        const rotate = row.getByTestId('site-secret-rotate');
        const remove = row.getByTestId('site-secret-remove');
        await row.scrollIntoViewIfNeeded();
        await expect(rotate).toBeInViewport({ ratio: 1 });
        await expect(remove).toBeInViewport({ ratio: 1 });
        await rotate.click();
        await expect(ownerPage.getByRole('heading', { name: 'Rotate CANARY_PLAIN' })).toBeVisible();
        await ownerPage.getByTestId('site-secret-cancel-rotate').click();
        await rotate.focus();
        await ownerPage.keyboard.press('Tab');
        await expect(remove).toBeFocused();
        await ownerPage.keyboard.press('Enter');
        await expect(ownerPage.getByTestId('site-secret-confirm-remove')).toBeVisible();
        await ownerPage.getByTestId('site-secret-remove-cancel').click();
        await ownerPage.setViewportSize(viewport);
      });

      await test.step('4. @ui:platform.shell.auth-consent-and-keys @action:api.code.plan @action:api.code.push @action:editor.content.list-pages @action:editor.content.load-page @action:editor.content.list-components @action:editor.content.palette-roles @action:editor.content.published-prefabs @action:editor.content.create-page @action:editor.content.save-page-draft @action:editor.content.publish-page Owner mints project program token via /account consent UI, verifies MCP, and releases custom client+server palette', async () => {
        const token = await mintProjectProgramToken(ownerPage, env, {
          subdomain,
          label: `Canary ${subdomain}`,
        });
        const mcp = await verifyMcpSession(env.apiOrigin, token.accessToken, subdomain);
        expect(mcp.toolCount).toBeGreaterThanOrEqual(10);

        await deployCanaryPalette(env.apiOrigin, token.accessToken, {
          brand: subdomain,
          expectedSecret: sealedSecretValue,
        });
      });

      await test.step('5. @ui:workbench.home.notes-and-icon Owner opens Workbench Home, updates Project Notes, and uploads Site Icon', async () => {
        await ownerPage.goto(`${siteOrigin}/workbench`, { waitUntil: 'networkidle' });
        await expect(ownerPage.getByTestId('workbench-home')).toBeVisible({ timeout: 45_000 });

        const noteText = `Canary note ${runTag}: verifying persistent project notes.`;
        await ownerPage.getByTestId('workbench-home-notes-edit').click();
        await ownerPage.getByTestId('workbench-home-notes-input').fill(noteText);
        await ownerPage.getByTestId('workbench-home-notes-save').click();
        await expect(ownerPage.getByTestId('workbench-home-notes-text')).toContainText(noteText, { timeout: 30_000 });

        await ownerPage.getByTestId('workbench-home-icon-upload').setInputFiles({
          name: 'canary-icon.png',
          mimeType: 'image/png',
          buffer: SYNTHETIC_PNG,
        });
        await expect(ownerPage.getByTestId('workbench-home-icon-picture')).toBeVisible({ timeout: 45_000 });

        // Reload to confirm both notes and icon persisted to backend storage.
        await ownerPage.reload({ waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('workbench-home-notes-text')).toContainText(noteText, { timeout: 30_000 });
        await expect(ownerPage.getByTestId('workbench-home-icon-picture')).toBeVisible({ timeout: 30_000 });
      });

      await test.step('6. @ui:workbench.pages.prefabs-lifecycle Owner creates and publishes a reusable prefab (canaryBanner)', async () => {
        await ownerPage.getByTestId('workbench-nav-prefabs').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });

        await ownerPage.getByTestId('pages-panel-create').click();
        const modal = ownerPage.getByTestId('pages-create-modal');
        await expect(modal).toBeVisible({ timeout: 15_000 });
        await modal.getByTestId('pages-create-input').fill('canaryBanner');
        await modal.getByTestId('pages-create-submit').click();
        await expect(modal).toBeHidden({ timeout: 30_000 });

        await insertFromBlockPicker(ownerPage, { query: 'heading', kind: 'component' });
        await waitForDraftSaved(ownerPage);
        await publishCurrentDraft(ownerPage, { title: 'Initial canary banner' });
      });

      await test.step('7. @ui:workbench.canvas.kits-and-media Owner creates /probe with custom block, prefab, and media; checks unpublished refusal, preview, and publish', async () => {
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });

        await ownerPage.getByTestId('pages-panel-create').click();
        const modal = ownerPage.getByTestId('pages-create-modal');
        await expect(modal).toBeVisible({ timeout: 15_000 });
        await modal.getByTestId('pages-create-input').fill('/probe');
        await modal.getByTestId('pages-create-submit').click();
        await expect(modal).toBeHidden({ timeout: 30_000 });

        // Insert deployed custom client+server block `canaryProbe`.
        await insertFromBlockPicker(ownerPage, { query: 'canaryProbe', kind: 'component', matchAttribute: 'canaryProbe' });
        // Insert published project prefab `canaryBanner`.
        await insertFromBlockPicker(ownerPage, { query: 'canaryBanner', kind: 'prefab', matchAttribute: 'canaryBanner' });
        // Insert Image block and upload a private PNG.
        await insertFromBlockPicker(ownerPage, { query: 'image', kind: 'component' });

        // The settings of the newly selected Image block open by their own button. The outline appears
        // once the block has a box; until then the canvas shows the settings by itself and withdraws
        // them when the box arrives. The button belongs to that closed state, and settings opened by
        // it stay open through the upload, the review and the preview.
        await waitForCanvasReady(ownerPage);
        const settingsButton = ownerPage.getByTestId('inspector-settings-button');
        await expect(settingsButton).toBeVisible({ timeout: 45_000 });
        await expect(settingsButton).toHaveAttribute('aria-pressed', 'false');
        const settingsPopover = ownerPage.getByTestId('canvas-settings');
        await expect(settingsPopover).toBeHidden();
        await settingsButton.click();
        await expect(settingsPopover).toBeVisible({ timeout: 20_000 });
        await expect(settingsButton).toHaveAttribute('aria-pressed', 'true');
        const pickerUploadBtn = settingsPopover.getByTestId('media-upload-src');
        const legacyUploadInput = settingsPopover.locator('input[type="file"][data-field="upload"]');
        await expect(pickerUploadBtn.or(legacyUploadInput)).toBeAttached({ timeout: 20_000 });
        const usesMediaPicker = await pickerUploadBtn.isVisible().catch(() => false);
        if (usesMediaPicker) {
          await pickerUploadBtn.click();
          const uploadModal = ownerPage.getByTestId('media-upload-modal');
          await expect(uploadModal).toBeVisible({ timeout: 15_000 });
          await uploadModal.getByTestId('media-file').setInputFiles({
            name: `canary-${runTag}.png`,
            mimeType: 'image/png',
            buffer: SYNTHETIC_PNG,
          });
          await uploadModal.getByTestId('media-upload-submit').click();
          await expect(uploadModal).toBeHidden({ timeout: 45_000 });
        } else {
          await legacyUploadInput.setInputFiles({
            name: `canary-${runTag}.png`,
            mimeType: 'image/png',
            buffer: SYNTHETIC_PNG,
          });
        }

        // Wait until the uploaded private media reference appears and Publish button becomes visible.
        const publishPictureBtn = usesMediaPicker
          ? settingsPopover.getByTestId('media-publish-src')
          : settingsPopover.getByRole('button', { name: /Publish this picture/i });
        await expect(publishPictureBtn).toBeVisible({ timeout: 45_000 });
        await waitForDraftSaved(ownerPage);

        // Cancelling the review leaves both the picture and draft private.
        await ownerPage.getByTestId('canvas-publish-button').filter({ visible: true }).click();
        const review = ownerPage.getByTestId('publish-modal');
        await expect(review.getByTestId('publish-modal-file')).toHaveCount(1);
        await review.getByTestId('publish-modal-cancel').click();
        await expect(review).toBeHidden();

        // Regression check for `media.share`: previewing a draft with unpublished media must succeed with 200.
        const [previewTab] = await Promise.all([
          ownerContext.waitForEvent('page'),
          ownerPage.getByTestId('canvas-open-preview').click(),
        ]);
        try {
          await previewTab.waitForLoadState('domcontentloaded');
          await expect(previewTab.locator('[data-test-id="canary-probe"]')).toBeVisible({ timeout: 45_000 });
        } finally {
          await previewTab.close();
        }

        // Now publish the picture itself, then publish /probe. The settings opened by the button are still open.
        await expect(settingsPopover).toBeVisible({ timeout: 20_000 });
        await expect(publishPictureBtn).toBeVisible({ timeout: 20_000 });
        await publishPictureBtn.click();
        await expect(settingsPopover.locator('[data-upload-status]')).toContainText(/File published/i, { timeout: 45_000 });
        await waitForDraftSaved(ownerPage);
        await publishCurrentDraft(ownerPage, { title: 'Canary probe live' });
      });

      await test.step('8. Anonymous incognito verification of /probe (client hydration, server action secret match, CDN image, robots/sitemap/404)', async () => {
        const anonContext = await browser.newContext();
        const anonPage = await anonContext.newPage();
        const anonDiag = attachPageDiagnostics(anonPage, 'incognito');
        try {
          const probeRes = await anonPage.goto(`${siteOrigin}/probe`, { waitUntil: 'networkidle' });
          expect(probeRes?.status()).toBe(200);

          const probeBlock = anonPage.locator('[data-test-id="canary-probe"]');
          await expect(probeBlock).toBeVisible({ timeout: 30_000 });
          await expect(probeBlock).toHaveAttribute('data-probe-state', 'ok', { timeout: 30_000 });
          await expect(probeBlock).toHaveAttribute('data-secret-match', 'true');
          await expect(probeBlock).toHaveAttribute('data-plain', plainSettingValue);

          // Verify published CDN image actually loaded in the anonymous browser.
          const img = anonPage.locator('img').first();
          await expect(img).toBeVisible({ timeout: 20_000 });
          const imgLoaded = await img.evaluate((el) => el.complete && el.naturalWidth > 0);
          expect(imgLoaded).toBe(true);

          await testInfo.attach('live-probe-page.png', {
            body: await anonPage.screenshot({ fullPage: true }),
            contentType: 'image/png',
          });

          const robots = await anonContext.request.get(`${siteOrigin}/robots.txt`);
          expect(robots.status()).toBe(200);
          const sitemap = await anonContext.request.get(`${siteOrigin}/sitemap.xml`);
          expect(sitemap.status()).toBe(200);
          const sitemapXml = await sitemap.text();
          expect(sitemapXml).toContain('<urlset');
          expect(sitemapXml).toContain(`${siteOrigin}/`);
          const missing = await anonContext.request.get(`${siteOrigin}/definitely-missing-${runTag}`);
          expect(missing.status()).toBe(404);

          anonDiag.assertClean('incognito live page');
        } finally {
          await anonContext.close();
        }
      });

      await test.step('9. @ui:workbench.scopes.create-rename-and-move @ui:workbench.roles.lifecycle-and-in-use-guard @ui:workbench.people.invites-rbac-and-removal Multi-user RBAC: Owner creates scope Blog + role Blog Editor + invite; Editor verifies allowed vs forbidden boundaries', async () => {
        // Create scope "Blog".
        await ownerPage.getByTestId('workbench-nav-scopes').click();
        await expect(ownerPage.getByTestId('workbench-scopes')).toBeVisible({ timeout: 30_000 });
        await ownerPage.getByTestId('scope-create').click();
        await expect(ownerPage.getByTestId('workbench-scope-page')).toBeVisible({ timeout: 20_000 });
        await ownerPage.getByTestId('scope-title').fill('Blog');
        await ownerPage.getByTestId('scope-save').click();
        if (await ownerPage.getByTestId('scope-editor-modal').isVisible().catch(() => false)) {
          await expect(ownerPage.getByTestId('scope-editor-modal')).toBeHidden({ timeout: 30_000 });
          await expect(ownerPage.locator('tr[data-test-id="scope-row"]').filter({ hasText: 'Blog' })).toBeVisible({ timeout: 30_000 });
        } else {
          await expect(ownerPage.getByRole('heading', { name: 'Blog', level: 1 })).toBeVisible({ timeout: 30_000 });
        }

        // Create custom role "Blog Editor" scoped ONLY to Blog (read/edit/publish).
        await ownerPage.getByTestId('workbench-nav-roles').click();
        await expect(ownerPage.getByTestId('workbench-roles')).toBeVisible({ timeout: 30_000 });
        const roleCreateBtn = ownerPage.getByTestId('role-create');
        const legacyRoleCreateLink = ownerPage.getByRole('link', { name: 'Create role' });
        await expect(roleCreateBtn.or(legacyRoleCreateLink)).toBeVisible({ timeout: 30_000 });
        const usesRoleModal = await roleCreateBtn.isVisible().catch(() => false);
        if (usesRoleModal) await roleCreateBtn.click();
        else await legacyRoleCreateLink.click();
        await expect(ownerPage.getByTestId('workbench-role-page')).toBeVisible({ timeout: 20_000 });
        await ownerPage.getByLabel('Role title').fill('Blog Editor');

        const opSelect = ownerPage.getByLabel('Operation');
        const scopeSelect = ownerPage.getByLabel('Capability scope');
        const addCapBtn = ownerPage.getByRole('button', { name: 'Add capability' });

        for (const opName of ['content.read', 'content.edit', 'content.publish']) {
          await pickSelectOption(ownerPage, opSelect, opName);
          await pickSelectOption(ownerPage, scopeSelect, 'Blog');
          await addCapBtn.click();
        }
        await ownerPage.getByRole('button', { name: 'Save role' }).click();
        if (usesRoleModal) {
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeHidden({ timeout: 30_000 });
          await expect(ownerPage.locator('tr[data-test-id="role-row"]').filter({ hasText: 'Blog Editor' })).toBeVisible({ timeout: 30_000 });
        } else {
          await expect(ownerPage.getByRole('heading', { name: 'Blog Editor', level: 1 })).toBeVisible({ timeout: 30_000 });
        }

        // Create invitation for "Blog Editor".
        await ownerPage.getByTestId('workbench-nav-people').click();
        const invitesBox = ownerPage.getByTestId('project-invitations');
        await expect(invitesBox).toBeVisible({ timeout: 30_000 });
        await expect(invitesBox.getByTestId('invitations-table').or(invitesBox.getByText('No invitations yet.'))).toBeVisible({ timeout: 30_000 });
        const inviteOpenBtn = ownerPage.getByTestId('invite-open');
        const legacyRolesField = invitesBox.getByLabel('Roles to offer');
        await expect(inviteOpenBtn.or(legacyRolesField)).toBeVisible({ timeout: 30_000 });
        const usesInviteModal = await inviteOpenBtn.isVisible().catch(() => false);
        const inviteContainer = usesInviteModal ? ownerPage.getByTestId('invite-modal') : invitesBox;
        if (usesInviteModal) {
          await inviteOpenBtn.click();
          await expect(inviteContainer).toBeVisible({ timeout: 15_000 });
        }
        await pickSelectOption(ownerPage, inviteContainer.getByLabel('Roles to offer'), 'Blog Editor');
        await ownerPage.keyboard.press('Escape');
        await inviteContainer.getByRole('button', { name: 'Create invitation' }).click();

        const createdBanner = ownerPage.getByTestId('invitation-created');
        await expect(createdBanner).toBeVisible({ timeout: 30_000 });
        const inviteHref = await createdBanner.locator('a.wb-access__url').getAttribute('href');
        expect(inviteHref).toBeTruthy();
        if (usesInviteModal) {
          await inviteContainer.getByRole('button', { name: 'Dismiss link' }).click();
          await expect(inviteContainer).toBeHidden({ timeout: 15_000 });
        }
        // Let the post-create invitations refresh settle before the second user accepts and advances access revision.
        await expect(
          invitesBox.locator('[data-test-id="invitation-row"][data-state="pending"]').filter({ hasText: 'Blog Editor' }),
        ).toHaveCount(1, { timeout: 30_000 });

        // Second user (Editor) signs in via WorkOS in an isolated BrowserContext and accepts the invite.
        editorContext = await browser.newContext(
          editorCreds.storageState ? { storageState: editorCreds.storageState } : {},
        );
        const editorPage = await editorContext.newPage();
        const editorDiag = attachPageDiagnostics(editorPage, 'editor');
        editorDiag.ignorePattern('/secrets');
        editorDiag.ignorePattern('previewToken=');

        await signInWithWorkOs(editorPage, env, editorCreds);
        await acceptInvitationInBrowser(editorPage, inviteHref);

        // Editor opens Workbench: sees the Secrets nav with a read-only stub and cannot read secrets via API.
        // People and Roles are reachable to every member of a site, and the host decides who may change anything.
        // Their absence from the sidebar lasted only until the project descriptor had loaded (about half a second),
        // so a "no admin navs" check raced the sidebar and failed whenever it ran later than that. The access is checked here.
        await editorPage.goto(`${siteOrigin}/workbench`, { waitUntil: 'domcontentloaded' });
        await expect(editorPage.getByTestId('workbench-home')).toBeVisible({ timeout: 45_000 });
        await expect(editorPage.getByTestId('workbench-nav-secrets')).toBeVisible();
        const editorAccess = await editorPage.evaluate(async () => {
          const project = await (await fetch('/__mosetta__/project')).json();
          const members = await (await fetch('/__mosetta__/members')).json();
          return {
            editor: project.editor,
            may: (project.may ?? []).map((grant) => grant.permission),
            manage: members.manage,
            assign: members.assign,
          };
        });
        expect(editorAccess.editor).toBe(true);
        expect(editorAccess.manage ?? false).toBe(false);
        expect(editorAccess.assign ?? false).toBe(false);
        expect(editorAccess.may).toEqual(expect.arrayContaining(['content.read', 'content.edit', 'content.publish']));
        expect(editorAccess.may.filter((permission) => permission.startsWith('roles.'))).toEqual([]);
        await editorPage.getByTestId('workbench-nav-secrets').click();
        await expect(editorPage.getByTestId('wb-secrets-forbidden')).toBeVisible({ timeout: 30_000 });
        await expect(editorPage.getByTestId('site-secret-form')).toHaveCount(0);

        // Negative security check: Editor cannot read secrets of this project via Workbench or Cabinet API.
        const hostSecretsProbe = await editorContext.request.get(`${siteOrigin}/__mosetta__/secrets`);
        expect([401, 403]).toContain(hostSecretsProbe.status());
        const secretsProbe = await editorContext.request.get(`${env.platformOrigin}/__mosetta__/sites/${encodeURIComponent(subdomain)}/secrets`);
        expect([401, 403]).toContain(secretsProbe.status());

        if (env.target !== 'prod') {
          await editorPage.getByTestId('workbench-nav-domains').click();
          const domains = editorPage.getByTestId('workbench-domains');
          await expect(domains.getByText('You need the Manage custom domains permission to change these settings.')).toBeVisible();
          await expect(domains.getByTestId('workbench-site-address')).toHaveAttribute('href', siteOrigin);
          await expect(domains.getByRole('button', { name: 'Add domain' })).toHaveCount(0);
          editorDiag.ignorePattern(`${siteOrigin}/__mosetta__/domains`);
          const mutation = await editorPage.evaluate(async () => {
            const response = await fetch('/__mosetta__/domains', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ domain: 'other.example.com' }),
            });
            const reply = await response.json();
            return { status: response.status, code: reply.error?.code };
          });
          expect(mutation).toEqual({ status: 403, code: 'DOMAIN_MANAGEMENT_REQUIRED' });
        }

        // Editor opens Pages, switches to Blog scope, creates and publishes /blog-post -> MUST SUCCEED.
        await editorPage.getByTestId('workbench-nav-pages').click();
        await expect(editorPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
        await selectWorkbenchScope(editorPage, 'Blog');
        await expect(editorPage.getByTestId('pages-panel-create')).toBeVisible({ timeout: 20_000 });

        // Verify Editor CANNOT see/edit Common's /probe page in Blog scope, and if switching to Common cannot create/publish there.
        await editorPage.getByTestId('pages-panel-create').click();
        const createModal = editorPage.getByTestId('pages-create-modal');
        await expect(createModal).toBeVisible({ timeout: 15_000 });
        await createModal.getByTestId('pages-create-input').fill('/blog-post');
        await createModal.getByTestId('pages-create-submit').click();
        await expect(createModal).toBeHidden({ timeout: 30_000 });

        await insertFromBlockPicker(editorPage, { query: 'heading', kind: 'component' });
        await waitForDraftSaved(editorPage);
        await publishCurrentDraft(editorPage, { title: 'Editor blog post' });

        // Verify /blog-post is publicly live (200).
        const anonCheck = await browser.newContext();
        try {
          const blogRes = await anonCheck.request.get(`${siteOrigin}/blog-post`);
          expect(blogRes.status()).toBe(200);
        } finally {
          await anonCheck.close();
        }

        // Negative check: Editor attempting to see or create pages in Common (outside Blog Editor role) must be refused.
        await editorPage.getByTestId('workbench-nav-pages').click();
        await expect(editorPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
        // The stage hosts declare scopes, and Common is among them for every member. Production keeps
        // the check behind the scope list its host actually offers.
        const offeredScopes = await editorPage.getByTestId('workbench-scope-picker').locator('option').allInnerTexts().catch(() => []);
        if (env.target !== 'prod' || offeredScopes.some((text) => text.trim().toLowerCase() === 'common')) {
          await selectWorkbenchScope(editorPage, 'Common');
          await expect(editorPage.locator('li[data-test-id="pages-route"][data-pattern="/probe"]')).toHaveCount(0);
          // The panel offers its create button to every member; the host is what refuses the command.
          editorDiag.ignorePattern('/createPage');
          await expect(editorPage.getByTestId('pages-panel-create')).toBeVisible();
          await editorPage.getByTestId('pages-panel-create').click();
          const deniedModal = editorPage.getByTestId('pages-create-modal');
          await expect(deniedModal).toBeVisible({ timeout: 15_000 });
          await deniedModal.getByTestId('pages-create-input').fill('/denied-common');
          await deniedModal.getByTestId('pages-create-submit').click();
          await expect(deniedModal).toContainText(/CONTENT_COMMAND_REFUSED|forbidden|refused/i, { timeout: 20_000 });
          await deniedModal.locator('button').filter({ hasText: /cancel|close/i }).first().click().catch(() => editorPage.keyboard.press('Escape'));
        }

        editorDiag.assertClean('editor RBAC session');

        // Owner deletes /blog-post and removes Editor from project; verify revocation takes effect.
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
        await selectWorkbenchScope(ownerPage, 'Blog');
        const blogRow = ownerPage.locator('li[data-test-id="pages-route"][data-page="blogPost"]');
        await expect(blogRow).toBeVisible({ timeout: 30_000 });
        await blogRow.getByTestId('pages-route-delete').click();
        const delModal = ownerPage.getByTestId('pages-delete-modal');
        await expect(delModal).toBeVisible({ timeout: 15_000 });
        await delModal.getByTestId('pages-delete-confirm').click();
        await expect(delModal).toBeHidden({ timeout: 30_000 });

        const anonAfterDel = await browser.newContext();
        try {
          const gone = await anonAfterDel.request.get(`${siteOrigin}/blog-post`);
          expect([404, 410]).toContain(gone.status());
        } finally {
          await anonAfterDel.close();
        }

        // Owner removes Editor from People page.
        await ownerPage.getByTestId('workbench-nav-people').click();
        await expect(ownerPage.getByTestId('workbench-people')).toBeVisible({ timeout: 30_000 });
        await expect(ownerPage.getByTestId('invitations-table')).toBeVisible({ timeout: 30_000 });
        const editorCard = ownerPage.getByTestId('person-row').filter({ hasText: /Blog Editor/i }).first();
        await expect(editorCard).toBeVisible({ timeout: 30_000 });
        await editorCard.getByTestId('person-manage').click();
        await expect(ownerPage.getByTestId('workbench-person')).toBeVisible({ timeout: 20_000 });
        await ownerPage.getByRole('button', { name: 'Remove from project' }).click();
        await ownerPage.getByTestId('person-remove-dialog-confirm').click();
        await expect(ownerPage.getByText(/no longer participates in the project/i)).toBeVisible({ timeout: 30_000 });

        // Verify Editor no longer has access to the project's workbench.
        const revokedRes = await editorPage.goto(`${siteOrigin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
        const revokedStatus = revokedRes?.status() ?? 200;
        if (revokedStatus === 200) {
          // Wait briefly for workbench gate / denial state if rendered client-side.
          await expect(editorPage.getByTestId('pages-panel')).toHaveCount(0, { timeout: 15_000 });
        } else {
          expect([401, 403]).toContain(revokedStatus);
        }
      });

      ownerDiag.assertClean('owner full platform E2E');
    } finally {
      if (editorContext) {
        await editorContext.close().catch(() => undefined);
      }
      if (siteCreated) {
        await retireSiteInCabinet(ownerPage, env, subdomain);
      }
      await ownerContext.close().catch(() => undefined);
    }
  });
});
