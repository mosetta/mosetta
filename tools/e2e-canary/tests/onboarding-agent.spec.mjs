import { expect, test } from '@playwright/test';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';
import { signInWithWorkOs } from '../lib/auth.mjs';
import { retireSiteInCabinet } from '../lib/cabinet.mjs';

const ONBOARDING_PROMPT = [
  'This is an automated platform health test.',
  'Create a minimal single-page landing site with a visible heading containing the exact marker MOSETTA_CANARY_OK and one simple custom block.',
  'Keep the page minimal and fast, and publish the home page when ready.',
].join(' ');

async function waitForAssistantTurnToSettle(page, timeoutMs = 4 * 60 * 1000) {
  const panel = page.getByTestId('assistant-panel');
  await expect(panel).toBeVisible({ timeout: 45_000 });

  // Wait briefly for the assistant to start working (or already have finished).
  await page.locator('[data-test-id="assistant-panel"][data-working="true"]').waitFor({ state: 'visible', timeout: 20_000 }).catch(() => null);

  // Now wait until data-working="true" clears and the input is re-enabled.
  await expect(panel).not.toHaveAttribute('data-working', 'true', { timeout: timeoutMs });
  await expect(page.getByTestId('assistant-input')).toBeEnabled({ timeout: 30_000 });

  // Ensure no fatal stream/HTTP error banner is shown.
  const errorBanner = page.getByTestId('assistant-error');
  if ((await errorBanner.count()) > 0 && await errorBanner.isVisible()) {
    throw new Error(`Assistant surfaced an error banner: ${await errorBanner.innerText()}`);
  }
}

async function answerInterviewQuestions(page, interview) {
  // Walk through fixed + model follow-up questions until stage === "words".
  for (let step = 0; step < 12; step++) {
    const stage = await interview.getAttribute('data-stage');
    if (stage === 'words' || stage === 'plan' || stage === 'name') break;

    // Wait for thinking indicator to finish if the model is generating a question.
    const thinking = page.getByTestId('interview-thinking');
    if (await thinking.isVisible().catch(() => false)) {
      await expect(thinking).toBeHidden({ timeout: 60_000 });
      const nextStage = await interview.getAttribute('data-stage');
      if (nextStage !== 'questions') break;
    }

    const qBox = page.getByTestId('interview-question');
    await expect(qBox).toBeVisible({ timeout: 45_000 });
    const qId = await qBox.getAttribute('data-question');

    if (qId === 'language') {
      await qBox.getByTestId('interview-option').filter({ hasText: /^English$/i }).first().click();
    } else if (qId === 'role') {
      await qBox.getByTestId('interview-option').filter({ hasText: /developer/i }).first().click();
    } else if (qId === 'has-site') {
      await qBox.getByTestId('interview-option').filter({ hasText: /starting a new one/i }).first().click();
    } else if (qId === 'kind') {
      const landingOpt = qBox.getByTestId('interview-option').filter({ hasText: /landing/i }).first();
      if (await landingOpt.count()) await landingOpt.click();
      else await qBox.getByTestId('interview-option').first().click();
    } else {
      // Dynamic model follow-up question: pick the first option (or fill free text) and advance.
      const options = qBox.getByTestId('interview-option');
      if ((await options.count()) > 0) {
        await options.first().click();
        // Multi-select model questions still require clicking "Continue".
        const nextBtn = qBox.getByTestId('interview-next');
        if (await nextBtn.isVisible().catch(() => false) && await nextBtn.isEnabled().catch(() => false)) {
          await nextBtn.click();
        }
      } else {
        const own = qBox.getByTestId('interview-own');
        await own.fill('Minimal automated canary landing page with marker MOSETTA_CANARY_OK');
        await qBox.getByTestId('interview-next').click();
      }
    }
    await page.waitForTimeout(400);
  }
}

test.describe('Mosetta Live Onboarding + Assistant Canary', () => {
  test('continues without a plan when the planner returns none', async ({ browser }) => {
    const env = loadCanaryEnv();
    test.skip(env.target === 'prod', 'The fallback is exercised on staging.');
    const creds = requireAccount(env.owner, 'owner');
    const context = await browser.newContext(creds.storageState ? { storageState: creds.storageState } : {});
    try {
      const page = await context.newPage();
      await signInWithWorkOs(page, env, creds);
      await page.goto(`${env.platformOrigin}/start`, { waitUntil: 'domcontentloaded' });
      const interview = page.getByTestId('interview');
      await expect(interview).toBeVisible({ timeout: 30_000 });
      await answerInterviewQuestions(page, interview);
      await page.getByTestId('interview-about').fill(ONBOARDING_PROMPT);
      await page.route('**/plan', (route) => route.fulfill({ json: { plan: null } }), { times: 1 });
      await page.getByTestId('interview-words-done').click();
      const skipPlan = page.getByTestId('interview-plan-accept');
      await expect(skipPlan).toHaveText('Go on without a plan');
      await expect(page.getByTestId('plan-page')).toHaveCount(0);
      await skipPlan.click();
      await expect(interview).toHaveAttribute('data-stage', 'name');
    } finally {
      await context.close();
    }
  });

  test('completes /start interview, creates site, builds via live agent in /workbench/assistant, publishes, and cleans up', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const ownerCreds = requireAccount(env.owner, 'owner');
    const subdomain = uniqueSubdomain('e2e-onb');
    const siteOrigin = env.siteOrigin(subdomain);

    const ownerContext = await browser.newContext(
      ownerCreds.storageState ? { storageState: ownerCreds.storageState } : {},
    );
    const ownerPage = await ownerContext.newPage();
    const ownerDiag = attachPageDiagnostics(ownerPage, 'onboarding-owner');
    // Publishing a draft deletes it while the canvas preview iframe may still be finishing its prior load.
    ownerDiag.ignorePattern('previewToken=');

    let siteCreated = false;

    try {
      await test.step('1. Owner signs in via WorkOS', async () => {
        await signInWithWorkOs(ownerPage, env, ownerCreds);
      });

      await test.step('2. @ui:platform.start.interview-and-launch @action:platform.start.move-in Walk through /start onboarding interview with deterministic autotest prompt', async () => {
        await ownerPage.goto(`${env.platformOrigin}/start`, { waitUntil: 'domcontentloaded' });
        const interview = ownerPage.getByTestId('interview');
        await expect(interview).toBeVisible({ timeout: 30_000 });

        await answerInterviewQuestions(ownerPage, interview);
        if ((await interview.getAttribute('data-stage')) === 'words') {
          await ownerPage.getByTestId('interview-about').fill(ONBOARDING_PROMPT);
          const planResponse = ownerPage.waitForResponse((response) =>
            new URL(response.url()).pathname.endsWith('/plan') && response.request().method() === 'POST', { timeout: 90_000 });
          await ownerPage.getByTestId('interview-words-done').click();
          const response = await planResponse;
          expect(response.ok()).toBe(true);
          expect(await response.json()).toMatchObject({ plan: { pages: expect.arrayContaining([expect.objectContaining({ path: '/' })]) } });
        }

        await expect(interview).toHaveAttribute('data-stage', 'plan', { timeout: 30_000 });
        const acceptPlanBtn = ownerPage.getByTestId('interview-plan-accept');
        await expect(acceptPlanBtn).toHaveText('Build this', { timeout: 90_000 });
        await expect(ownerPage.getByTestId('plan-page').first()).toBeVisible();
        await acceptPlanBtn.click();

        // Stage: name -> enter unique subdomain and launch site creation.
        await expect(interview).toHaveAttribute('data-stage', 'name', { timeout: 20_000 });
        await ownerPage.getByTestId('start-subdomain').fill(subdomain);
        await ownerPage.getByTestId('start-build').click();
        siteCreated = true;
      });

      await test.step('3. @ui:workbench.assistant.onboarding-build Wait for live assistant build in /workbench/assistant and publish home page', async () => {
        await ownerPage.waitForURL((url) => url.origin === siteOrigin && url.pathname.startsWith('/workbench'), { timeout: 90_000 });

        // Guard against blank screen or stuck studio fallback error.
        await expect(ownerPage.getByTestId('workbench')).toBeVisible({ timeout: 45_000 });
        const fallbackAlert = ownerPage.locator('[data-test-id="studio-fallback"] [role="alert"]');
        expect(await fallbackAlert.count()).toBe(0);

        await waitForAssistantTurnToSettle(ownerPage, 5 * 60 * 1000);

        await testInfo.attach('onboarding-assistant-after-build.png', {
          body: await ownerPage.screenshot({ fullPage: true }),
          contentType: 'image/png',
        });

        // Check if home page is already published; if still draft (404), ask assistant to publish it.
        const probeBefore = await ownerContext.request.get(`${siteOrigin}/`);
        if (probeBefore.status() !== 200) {
          await ownerPage.getByTestId('assistant-input').fill('Please publish the home page now.');
          await ownerPage.getByTestId('assistant-send').click();
          await waitForAssistantTurnToSettle(ownerPage, 3 * 60 * 1000);

          await testInfo.attach('onboarding-assistant-after-publish.png', {
            body: await ownerPage.screenshot({ fullPage: true }),
            contentType: 'image/png',
          });
        }

        // Verify the assistant did not hit a platform CONFLICT / 403 block.
        const replies = await ownerPage.getByTestId('assistant-reply').allInnerTexts();
        const combined = replies.join('\n');
        expect(combined).not.toMatch(/\bCONFLICT\b/);
      });

      await test.step('4. Verify published onboarding site renders cleanly in anonymous incognito browser', async () => {
        const anonContext = await browser.newContext();
        const anonPage = await anonContext.newPage();
        const anonDiag = attachPageDiagnostics(anonPage, 'onboarding-incognito');
        try {
          const res = await anonPage.goto(`${siteOrigin}/`, { waitUntil: 'networkidle' });
          expect(res?.status()).toBe(200);

          const bodyText = (await anonPage.locator('body').innerText()).trim();
          expect(bodyText.length).toBeGreaterThan(10);

          await testInfo.attach('onboarding-live-site.png', {
            body: await anonPage.screenshot({ fullPage: true }),
            contentType: 'image/png',
          });

          anonDiag.assertClean('onboarding live site');
        } finally {
          await anonContext.close();
        }
      });

      ownerDiag.assertClean('onboarding owner session');
    } finally {
      if (siteCreated) {
        await retireSiteInCabinet(ownerPage, env, subdomain);
      }
      await ownerContext.close().catch(() => undefined);
    }
  });
});
