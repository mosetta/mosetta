import { expect, test } from '@playwright/test';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';
import { loadCanaryEnv } from '../lib/env.mjs';
import {
  STAGE_FLEET_PROJECTS,
  verifyProjectCatalog,
  WORKBENCH_REQUIRED_TABS,
} from '../scripts/paletteSelfCheck.mjs';

const STAGE_TARGETS = new Set(['stage', 'stage-vps']);
const SHOWCASE_WORKBENCH_SITES = ['docs', 'landing'];
const IGNORED_FAILED_PATTERNS = ['static.cloudflareinsights.com/beacon.min.js', '/cdn-cgi/rum'];

function attachStrictNetworkGuard(page, label) {
  const failedRequests = [];
  const httpErrors = [];

  page.on('requestfailed', (request) => {
    const url = request.url();
    const errorText = request.failure()?.errorText ?? 'unknown';
    // Ignore aborted requests triggered by navigation teardown or blocked third-party RUM beacons.
    if (errorText === 'net::ERR_ABORTED') return;
    if (IGNORED_FAILED_PATTERNS.some((pattern) => url.includes(pattern))) return;
    failedRequests.push(`[${label}] requestfailed: ${request.method()} ${url} (${errorText})`);
  });

  page.on('response', (response) => {
    const status = response.status();
    if (status < 400) return;
    const url = response.url();
    if (IGNORED_FAILED_PATTERNS.some((pattern) => url.includes(pattern))) return;
    httpErrors.push(`[${label}] HTTP ${status} ${response.request().method()} ${url}`);
  });

  return {
    clear() {
      failedRequests.length = 0;
      httpErrors.length = 0;
    },
    assertClean(stage) {
      const problems = [...failedRequests, ...httpErrors];
      if (problems.length > 0) {
        throw new Error(`Unexpected network/HTTP errors during "${stage}" (${label}):\n${problems.join('\n')}`);
      }
    },
  };
}

test.describe('Mosetta Stage Fleet Health Canary', () => {
  test('all permanent staging projects serve HTTP 200, valid catalog discovery, and healthy icon/cover assets', async ({ browser }) => {
    const env = loadCanaryEnv();
    test.skip(!STAGE_TARGETS.has(env.target), 'Stage fleet health suite targets stage-cf and stage-vps only');

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const failures = [];

    try {
      for (const project of STAGE_FLEET_PROJECTS) {
        const origin = env.siteOrigin(project.subdomain);
        await test.step(`Check ${project.subdomain} (${origin})`, async () => {
          const page = await context.newPage();
          const diag = attachPageDiagnostics(page, `fleet:${project.subdomain}`);
          const net = attachStrictNetworkGuard(page, `fleet:${project.subdomain}`);
          try {
            const response = await page.goto(`${origin}/`, { waitUntil: 'networkidle', timeout: 45_000 });
            expect(response?.status(), `${origin}/ HTTP status`).toBe(200);
            const bodyText = (await page.locator('body').innerText()).trim();
            expect(bodyText.length, `${origin}/ rendered non-empty text`).toBeGreaterThan(0);

            diag.assertClean(`${project.subdomain} home`);
            net.assertClean(`${project.subdomain} home`);

            const catalog = await verifyProjectCatalog({
              origin,
              project: project.subdomain,
              expectedPalette: project.palette,
              requireAssets: project.requireAssets,
            });
            expect(catalog.palettes.length, `${project.subdomain} catalog palettes`).toBeGreaterThan(0);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failures.push(`${project.subdomain} (${origin}): ${message}`);
          } finally {
            await page.close();
          }
        });
      }
    } finally {
      await context.close();
    }

    expect(failures, `Stage fleet failures on ${env.target}:\n${failures.join('\n\n')}`).toEqual([]);
  });

  test('permanent showcase projects (docs, landing) expose required Workbench sidebar tabs and healthy Media/Telemetry views', async ({ browser }) => {
    const env = loadCanaryEnv();
    test.skip(!STAGE_TARGETS.has(env.target), 'Stage fleet Workbench check targets stage-cf and stage-vps only');

    const secret = env.e2eSignInSecret;
    expect(secret, 'E2E_SIGN_IN_SECRET is required for stage-fleet authenticated Workbench checks').toBeTruthy();
    const fleetEmail = process.env.E2E_FLEET_EMAIL?.trim() || 'testowner@mosetta.dev';

    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();

    try {
      await test.step(`Sign in to ${env.authOrigin} via /e2e/sign-in`, async () => {
        const signInRes = await context.request.post(`${env.authOrigin}/e2e/sign-in`, {
          headers: {
            authorization: `Bearer ${secret}`,
            'content-type': 'application/json',
          },
          data: { email: fleetEmail },
          maxRedirects: 0,
        });
        expect(signInRes.status(), `POST ${env.authOrigin}/e2e/sign-in status`).toBe(200);
      });

      const failures = [];
      for (const subdomain of SHOWCASE_WORKBENCH_SITES) {
        const origin = env.siteOrigin(subdomain);
        await test.step(`Verify ${subdomain} /workbench sidebar tabs and Media/Telemetry views`, async () => {
          const diag = attachPageDiagnostics(page, `workbench:${subdomain}`);
          const net = attachStrictNetworkGuard(page, `workbench:${subdomain}`);
          try {
            const wbRes = await page.goto(`${origin}/workbench`, { waitUntil: 'networkidle', timeout: 45_000 });
            const wbStatus = wbRes?.status() ?? 0;
            if (wbStatus !== 200) {
              const snippet = (await page.locator('body').innerText().catch(() => '')).trim().slice(0, 220);
              throw new Error(
                `Expected HTTP 200 on ${origin}/workbench for ${fleetEmail}, got HTTP ${wbStatus}`
                + (snippet ? ` ("${snippet}")` : ''),
              );
            }

            const sidebar = page.getByTestId('workbench-sidebar');
            await expect(sidebar, `${origin}/workbench sidebar visible`).toBeVisible({ timeout: 30_000 });

            const missingTabs = [];
            for (const tab of WORKBENCH_REQUIRED_TABS) {
              const visible = await sidebar.getByTestId(tab.testId).isVisible().catch(() => false);
              if (!visible) missingTabs.push(`${tab.label} (${tab.testId})`);
            }
            if (missingTabs.length > 0) {
              throw new Error(`${origin}/workbench missing mandatory sidebar tabs: ${missingTabs.join(', ')}`);
            }

            diag.assertClean(`${subdomain} /workbench`);
            net.assertClean(`${subdomain} /workbench`);

            // Direct visit to /workbench/media
            diag.clear();
            net.clear();
            const mediaRes = await page.goto(`${origin}/workbench/media`, { waitUntil: 'networkidle', timeout: 45_000 });
            expect(mediaRes?.status(), `${origin}/workbench/media HTTP status`).toBe(200);
            await expect(page.getByTestId('media-library'), `${origin}/workbench/media rendered`).toBeVisible({ timeout: 30_000 });
            diag.assertClean(`${subdomain} /workbench/media`);
            net.assertClean(`${subdomain} /workbench/media`);

            // Direct visit to /workbench/telemetry
            diag.clear();
            net.clear();
            const telemetryRes = await page.goto(`${origin}/workbench/telemetry`, { waitUntil: 'networkidle', timeout: 45_000 });
            expect(telemetryRes?.status(), `${origin}/workbench/telemetry HTTP status`).toBe(200);
            await expect(page.getByTestId('telemetry-workspace'), `${origin}/workbench/telemetry rendered`).toBeVisible({ timeout: 30_000 });
            await expect(page.getByTestId('telemetry-unavailable'), `${origin}/workbench/telemetry signed-in state`).toHaveCount(0);
            diag.assertClean(`${subdomain} /workbench/telemetry`);
            net.assertClean(`${subdomain} /workbench/telemetry`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failures.push(`${subdomain} (${origin}): ${message}`);
          } finally {
            page.removeAllListeners('console');
            page.removeAllListeners('pageerror');
            page.removeAllListeners('response');
            page.removeAllListeners('request');
            page.removeAllListeners('requestfinished');
            page.removeAllListeners('requestfailed');
          }
        });
      }

      expect(failures, `Stage fleet Workbench failures on ${env.target}:\n${failures.join('\n\n')}`).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
