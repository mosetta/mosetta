import { expect } from '@playwright/test';

const BOT_OR_MFA_RE = /be sure you are human|verify you are human|captcha|turnstile|hcaptcha|enter the code|verification code|check your email|two-factor|2fa|authenticator/i;

async function assertNoCaptchaOrOtp(page, stage) {
  const hasCaptchaFrame = await page.locator('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"]').count();
  if (hasCaptchaFrame > 0) {
    throw new Error(`WorkOS/IdP presented a CAPTCHA or anti-bot challenge during "${stage}" at ${page.url()}. Automated runs must not bypass CAPTCHAs.`);
  }
  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (BOT_OR_MFA_RE.test(bodyText)) {
    throw new Error(`WorkOS/IdP requested interactive verification (CAPTCHA/OTP/2FA) during "${stage}" at ${page.url()}: ${bodyText.slice(0, 260)}`);
  }
}

/**
 * Sign in via the real platform -> auth.mosetta.* -> WorkOS AuthKit Email+Password flow.
 * Supports both single-step (email+password together) and two-step (email -> Continue -> password) WorkOS layouts.
 */
export async function signInWithWorkOs(page, env, credentials, options = {}) {
  // Stage-only E2E seam: obtain a genuine short-lived (1h) __Host-mosetta-session cookie
  // on authOrigin, then let the browser complete the real Mosetta OAuth /authorize PKCE redirect.
  if (env.target !== 'prod' && env.e2eSignInSecret && credentials.hasE2eSignIn) {
    const res = await page.context().request.post(`${env.authOrigin}/e2e/sign-in`, {
      headers: {
        authorization: `Bearer ${env.e2eSignInSecret}`,
        'content-type': 'application/json',
      },
      data: env.signInBody(credentials),
      maxRedirects: 0,
    }).catch(() => { throw new Error('Stage sign-in request failed'); });
    if (res.status() !== 200) {
      throw new Error(`Stage POST ${env.authOrigin}/e2e/sign-in for ${credentials.role} failed with HTTP ${res.status()}`);
    }
  }

  const startUrl = options.returnUrl
    ? `${env.authOrigin}/start?return=${encodeURIComponent(options.returnUrl)}`
    : `${env.platformOrigin}/`;

  await page.goto(startUrl, { waitUntil: 'domcontentloaded' });

  // If landed on Cabinet home while signed out, wait for account check to settle (cab-who vs Sign in link).
  if (page.url().startsWith(env.platformOrigin)) {
    const signedInMenu = page.locator('.cab-who:not(.cab-who--skeleton)');
    const signInLink = page.getByRole('link', { name: 'Sign in', exact: true });
    await Promise.race([
      signedInMenu.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => null),
      signInLink.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => null),
    ]);
    if (await signedInMenu.isVisible()) return;
    await signInLink.click();
    // Wait until either Mosetta SSO brings us right back signed-in (.cab-who:not(.cab-who--skeleton)),
    // or we land on the external OIDC provider (WorkOS) / auth sign-in screen.
    await Promise.race([
      signedInMenu.waitFor({ state: 'visible', timeout: 30_000 }).catch(() => null),
      page.waitForURL((url) => url.origin !== env.platformOrigin && url.origin !== env.authOrigin, { timeout: 30_000 }).catch(() => null),
    ]);
    if (page.url().startsWith(env.platformOrigin) && await signedInMenu.isVisible()) return;
  }

  // Wait until we arrive at WorkOS AuthKit (or bounce straight back if already signed in via Mosetta SSO).
  await page.waitForLoadState('domcontentloaded');
  if (page.url().startsWith(env.platformOrigin) || (options.returnUrl && page.url().startsWith(new URL(options.returnUrl).origin))) {
    if (page.url().startsWith(env.platformOrigin)) {
      await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible({ timeout: 30_000 });
    }
    return;
  }

  if (env.pooled) throw new Error('Stage account was redirected to interactive sign-in');
  // If we were relying on a saved Mosetta storageState and still got sent to WorkOS, the 30-day session expired.
  if (credentials.storageState && (!credentials.email || !credentials.password)) {
    throw new Error(
      `Saved Mosetta session for "${credentials.role ?? 'account'}" expired (redirected to ${new URL(page.url()).origin}). `
      + 'Run "pnpm run auth:capture" and refresh the E2E_*_STORAGE_B64 secret.',
    );
  }

  await assertNoCaptchaOrOtp(page, 'workos-landing');

  // Step 1: Email input.
  const emailInput = page.locator('input[type="email"], input[name="email"], input[autocomplete="username"], input[autocomplete="email"]').first();
  await emailInput.waitFor({ state: 'visible', timeout: 30_000 });
  await emailInput.fill(credentials.email);

  // Check if password is already visible on the same screen or requires clicking Continue first.
  const passwordInput = page.locator('input[type="password"], input[name="password"]').first();
  if (!(await passwordInput.isVisible().catch(() => false))) {
    const emailFormSubmit = emailInput.locator('xpath=ancestor::form[1]//button[@type="submit"]').first();
    if (await emailFormSubmit.count()) {
      await emailFormSubmit.click();
    } else {
      await emailInput.press('Enter');
    }
    await page.waitForLoadState('domcontentloaded').catch(() => null);
    await assertNoCaptchaOrOtp(page, 'workos-after-email');
    await passwordInput.waitFor({ state: 'visible', timeout: 30_000 });
  }

  // Step 2: Password input + submit.
  await passwordInput.fill(credentials.password);
  const passwordFormSubmit = passwordInput.locator('xpath=ancestor::form[1]//button[@type="submit"]').first();
  if (await passwordFormSubmit.count()) {
    await passwordFormSubmit.click();
  } else {
    await passwordInput.press('Enter');
  }

  // Wait until redirected back to Mosetta (platform or target return origin).
  const expectedOrigin = options.returnUrl ? new URL(options.returnUrl).origin : env.platformOrigin;
  try {
    await page.waitForURL((url) => url.origin === expectedOrigin || url.origin === env.platformOrigin || (url.origin === env.authOrigin && !url.pathname.startsWith('/start') && !url.pathname.startsWith('/callback')), {
      timeout: 45_000,
    });
  } catch (error) {
    await assertNoCaptchaOrOtp(page, 'workos-after-password');
    throw error;
  }

  if (expectedOrigin === env.platformOrigin && page.url().startsWith(env.platformOrigin)) {
    await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible({ timeout: 30_000 });
  }
}

/**
 * Mint a real project-scoped Owner program token via the signed-in browser's /account -> /authorize consent UI.
 * Avoids storing expiring refresh tokens in CI secrets while also testing the consent UI end-to-end.
 */
export async function mintProjectProgramToken(page, env, { subdomain, label }) {
  await page.goto(`${env.authOrigin}/account`, { waitUntil: 'domcontentloaded' });
  const startForm = page.locator('form[action="/account/program/start"]');
  await expect(startForm).toBeVisible({ timeout: 30_000 });
  const labelInput = startForm.locator('input[name="label"]');
  if (await labelInput.count()) {
    await labelInput.fill(label);
  }
  await page.getByTestId('identity-account-new-program').click();

  // Consent screen at auth.mosetta.*/authorize?request=...
  await page.waitForURL((url) => url.origin === env.authOrigin && url.pathname === '/authorize', { timeout: 30_000 });
  const approveButton = page.getByTestId('identity-consent-approve-button');
  await expect(approveButton).toBeVisible({ timeout: 30_000 });

  // Locate the <details data-consent-project> section matching our newly created subdomain.
  const projectSections = page.locator('details[data-consent-project]');
  const count = await projectSections.count();
  let matchedSection = null;
  for (let i = 0; i < count; i++) {
    const section = projectSections.nth(i);
    const nameText = (await section.locator('[data-consent-project-name]').innerText()).trim().toLowerCase();
    if (nameText === subdomain.toLowerCase() || nameText.includes(subdomain.toLowerCase())) {
      matchedSection = section;
      break;
    }
  }
  if (!matchedSection) {
    const names = [];
    for (let i = 0; i < count; i++) names.push(await projectSections.nth(i).locator('[data-consent-project-name]').innerText());
    throw new Error(`Could not find project "${subdomain}" on consent page. Found: ${names.join(', ')}`);
  }

  // Open <details> if collapsed.
  if ((await matchedSection.getAttribute('open')) === null) {
    await matchedSection.locator('summary').click();
  }

  // Check the "Owner" role template checkbox inside this project section.
  const ownerRow = matchedSection.getByTestId('identity-consent-template-row').filter({
    has: page.locator('strong[data-consent-label]', { hasText: /^Owner$/i }),
  }).first();
  await expect(ownerRow).toBeVisible({ timeout: 15_000 });
  const ownerCheckbox = ownerRow.locator('input[type="checkbox"][name^="template."]').first();
  await ownerCheckbox.check();

  await approveButton.click();

  // Callback renders the one-time program key JSON inside <pre data-test-id="identity-account-new-key">,
  // which may be inside a collapsed <details> ("One-line JSON credentials").
  const keyPre = page.getByTestId('identity-account-new-key');
  await keyPre.waitFor({ state: 'attached', timeout: 30_000 });
  if (!(await keyPre.isVisible())) {
    const detailsSummary = keyPre.locator('xpath=ancestor::details[1]/summary').first();
    if (await detailsSummary.count()) await detailsSummary.click();
  }
  await expect(keyPre).toBeVisible({ timeout: 15_000 });
  const raw = await keyPre.innerText();
  const parsed = JSON.parse(raw);
  if (!parsed?.access_token) {
    throw new Error('Program key JSON did not include access_token');
  }
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token ?? null,
    clientId: parsed.client_id ?? null,
  };
}

/**
 * Accept an invitation URL (`https://auth.mosetta.org/invite?secret=...`) in an already signed-in browser context.
 */
export async function acceptInvitationInBrowser(page, inviteUrl) {
  await page.goto(inviteUrl, { waitUntil: 'domcontentloaded' });
  const acceptBtn = page.locator('form[action="/invite"] button[type="submit"]');
  await expect(acceptBtn).toBeVisible({ timeout: 30_000 });
  await expect(acceptBtn).toContainText(/Accept project roles/i);
  await acceptBtn.click();
  await expect(page.getByRole('heading', { name: /Invitation accepted/i })).toBeVisible({ timeout: 30_000 });
}
