import type {
  IIdentityAccountFamily,
  IIdentityConsentTemplate,
  IIdentityTokens,
} from '@mosetta/identity';
import { consentChoices, consentPickerScript } from '../ui/consentPicker';
import { escapeIdentityHtml as escape, identityPage } from '../ui/identityPage';
import { isNoExpirationSession } from '../ui/keyPresets';

const timestamp = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC' });

export function formatAccountInstant(seconds: number): string {
  const date = new Date(seconds * 1000);
  return '<time datetime="' + date.toISOString() + '">' + escape(timestamp.format(date)) + '</time>';
}

const KEY_COPY_SCRIPT = String.raw`
(() => {
  const copy = async (text, fallbackEl) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    if (fallbackEl && typeof fallbackEl.select === 'function') {
      fallbackEl.focus();
      fallbackEl.select();
      try { return document.execCommand('copy'); } catch {}
    }
    return false;
  };
  for (const btn of document.querySelectorAll('[data-copy-button]')) {
    const original = btn.textContent;
    btn.addEventListener('click', async () => {
      const target = btn.getAttribute('data-copy-source');
      const input = document.querySelector('[data-test-id="identity-account-token-input"]');
      const pre = document.querySelector('[data-test-id="identity-account-new-key"]');
      const text = target === 'json' ? (pre ? pre.textContent : '') : (input ? input.value : '');
      if (!text) return;
      const ok = await copy(text, target === 'json' ? null : input);
      if (ok) {
        btn.textContent = 'Copied!';
        btn.classList.add('button--copied');
        setTimeout(() => {
          btn.textContent = original;
          btn.classList.remove('button--copied');
        }, 1800);
      }
    });
  }
})();`;

export interface IProgramKeyPageViewModel {
  readonly issuer: string;
  readonly clientId: string;
  readonly tokens: IIdentityTokens;
}

/** Pure HTML renderers for `/account/program/*` and status pages. */
export class AccountProgramViews {
  static renderEditPage(
    family: IIdentityAccountFamily,
    templates: readonly IIdentityConsentTemplate[],
    missingSelection = false,
  ): Response {
    return identityPage(
      'Edit access for ' + family.label,
      '<p class="lead">Update the permissions this key can use without rotating your token.</p>'
      + '<p class="hint">Changes take effect within 10 seconds. Already-issued delegated sub-tokens are not widened.</p>'
      + '<form method="post" action="/account/program/edit"><input type="hidden" name="id" value="' + escape(family.id) + '">'
      + (missingSelection ? '<p class="notice notice--error" role="alert">Select a role or at least one operation.</p>' : '')
      + (templates.length
        ? consentChoices(templates, { initialCeiling: family.ceiling, mode: 'explicit' })
        : '<p class="notice">You have no access you can grant.</p>')
      + '<div class="actions">'
      + (templates.length ? '<button class="button button--primary" type="submit" data-test-id="identity-account-save-access">Save access</button>' : '')
      + '<a class="button" href="/account">Cancel</a></div></form>',
      {
        layout: 'consent',
        privateAccount: true,
        originCheckedForm: true,
        status: missingSelection ? 400 : 200,
        script: templates.length ? consentPickerScript : undefined,
      },
    );
  }

  static renderProgramKeyPage(model: IProgramKeyPageViewModel): Response {
    const isStatic = model.tokens.staticPass === true;
    const bundle = isStatic
      ? { issuer: model.issuer, client_id: model.clientId, token_type: 'Bearer', access_token: model.tokens.accessToken,
        access_expires_at: model.tokens.expiresAt, session_expires_at: model.tokens.sessionExpiresAt, static: true }
      : { issuer: model.issuer, client_id: model.clientId, token_type: 'Bearer', access_token: model.tokens.accessToken,
        refresh_token: model.tokens.refreshToken, access_expires_at: model.tokens.expiresAt, session_expires_at: model.tokens.sessionExpiresAt };
    const noExpiry = isNoExpirationSession(Math.floor(Date.now() / 1000), model.tokens.sessionExpiresAt);
    const expiryLabel = noExpiry ? 'Never (until revoked)' : formatAccountInstant(model.tokens.sessionExpiresAt);
    const usageHint = isStatic
      ? 'Paste this single-line token into your <code>MOSETTA_TOKEN</code> CI/CD secret. You can edit its access or revoke it anytime from your Account page.'
      : 'The access pass lasts up to ten minutes. Refresh rotation does not extend the absolute connection end. Do not retry a refresh after an unknown response.';
    return identityPage(
      'Copy your program key',
      '<p class="notice">This key is shown once. Copy it to a trusted credential store before leaving this page.</p>'
      + '<div class="key-card"><div class="key-card__label"><span>' + (isStatic ? 'MOSETTA_TOKEN' : 'Access token') + '</span>'
      + '<span class="badge badge--active">' + (isStatic ? 'Static CI / API key' : 'OAuth bundle') + '</span></div>'
      + '<div class="key-row"><input class="key-input" type="text" readonly value="' + escape(model.tokens.accessToken)
      + '" aria-label="Program token" data-test-id="identity-account-token-input">'
      + '<button class="button button--primary" type="button" data-copy-button data-copy-source="token" data-test-id="identity-account-copy-token">Copy token</button></div>'
      + '<div class="key-meta"><span><strong>Expires:</strong> ' + expiryLabel + '</span><span><strong>Client:</strong> <code>'
      + escape(model.clientId) + '</code></span></div></div><p class="hint">' + usageHint + '</p>'
      + '<details><summary>One-line JSON credentials</summary><pre data-test-id="identity-account-new-key">' + escape(JSON.stringify(bundle)) + '</pre>'
      + '<div class="actions"><button class="button" type="button" data-copy-button data-copy-source="json" data-test-id="identity-account-copy-json">Copy one-line JSON</button></div></details>'
      + '<div class="actions"><a class="button button--primary" href="/account">Done</a></div>',
      { layout: 'consent', privateAccount: true, script: KEY_COPY_SCRIPT },
    );
  }

  static renderCancelledPage(): Response {
    return identityPage('Program connection cancelled', '<div class="actions"><a class="button" href="/account">Back to account</a></div>', { privateAccount: true });
  }

  static renderSignInAgainPage(): Response {
    return identityPage('Sign in again', '<div class="actions"><a class="button button--primary" href="/account">Continue to account</a></div>', { status: 401, privateAccount: true });
  }

  static renderErrorPage(message: string, status: number): Response {
    return identityPage(
      'Account operation did not finish',
      '<p class="notice notice--error">' + escape(message)
      + '</p><p>If key creation had an unknown result, inspect the program list and revoke the uncertain connection. Start a new consent flow for a new key.</p>'
      + '<div class="actions"><a class="button button--primary" href="/account">Back to account</a></div>',
      { status, privateAccount: true },
    );
  }
}
