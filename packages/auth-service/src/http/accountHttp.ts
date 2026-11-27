import { AccessPassPolicy, IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IdentityAccountManager, IIdentityAccountCursor, IIdentityAccountFamily, TProgramKeyExpiry } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE } from '@mosetta/server-action/core';
import { cookieHeader } from '../cookies/cookies';
import { escapeIdentityHtml as escape, identityPage, identityScopeLabel } from '../ui/identityPage';
import {
  defaultLabelForPreset,
  isNoExpirationSession,
  PROGRAM_KEY_EXPIRY_OPTIONS,
  PROGRAM_KEY_PRESETS,
  programKeyExpiryOf,
  programKeyPresetOf,
  programProjectHintOf,
} from '../ui/keyPresets';
import type { IdentitySignIn } from './signIn';
import { IdentityReplies } from '../transport/transport';

export const IDENTITY_ACCOUNT_PATH = '/account';
const paths = new Set(['/account', '/account/revoke', '/account/program/start', '/account/program/callback']);
const timestamp = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC' });
const instant = (seconds: number): string => {
  const date = new Date(seconds * 1000);
  return '<time datetime="' + date.toISOString() + '">' + escape(timestamp.format(date)) + '</time>';
};

const keyCopyScript = String.raw`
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

/** Root-rendered personal account. No palette, project role or JavaScript receives account authority. */
export class IdentityAccountHttp {
  constructor(private readonly origin: string, private readonly home: string,
    private readonly signIn: Pick<IdentitySignIn, 'access' | 'accountBrowser'>, private readonly account: IdentityAccountManager) {
    if (new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
  }

  private static redirect(location: string, clear = false): Response {
    const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    if (clear) headers.set('set-cookie', cookieHeader(BROWSER_SESSION_COOKIE, '', { maxAge: 0 }));
    return new Response(null, { status: 303, headers });
  }

  private row(family: IIdentityAccountFamily, current: string): string {
    const ended = family.revokedAt !== null || family.expiresAt <= Math.floor(Date.now() / 1000);
    const ceiling = family.ceiling === null ? '' : '<details><summary>Access granted at connection</summary><ul class="list">'
      + family.ceiling.map((one) => '<li><code>' + escape(one.permission) + '</code><span class="scope">Project <code>' + escape(one.projectId)
        + '</code> · ' + identityScopeLabel(one.scopeId) + '</span></li>').join('') + '</ul></details>';
    const status = ended ? (family.revokedAt === null ? 'Expired' : 'Revoked') : 'Active';
    const expiryHtml = isNoExpirationSession(family.createdAt, family.expiresAt)
      ? 'Never (until revoked)'
      : instant(family.expiresAt);
    return '<article class="panel" data-test-id="identity-account-family" data-kind="' + family.kind + '">'
      + '<header class="family-heading"><h3>' + escape(family.label) + '</h3><div class="badges">'
      + (family.id === current ? '<span class="badge badge--current">This session</span>' : '')
      + '<span class="badge' + (ended ? '' : ' badge--active') + '">' + status + '</span></div></header>'
      + '<dl class="family-meta"><div><dt>Created</dt><dd>' + instant(family.createdAt) + '</dd></div>'
      + '<div><dt>Expires</dt><dd>' + expiryHtml + '</dd></div>'
      + '<div><dt>Last fully verified identity</dt><dd>' + (family.lastVerifiedAtMs === null ? 'Not recorded' : instant(family.lastVerifiedAtMs / 1000)) + '</dd></div>'
      + (family.revokedAt === null ? '' : '<div><dt>Revoked</dt><dd>' + instant(family.revokedAt) + '</dd></div>') + '</dl>'
      + (family.clientId ? '<p class="hint">Client <code>' + escape(family.clientId) + '</code></p>' : '') + ceiling
      + (ended ? '' : '<form class="actions" method="post" action="/account/revoke"><input type="hidden" name="id" value="' + escape(family.id) + '">'
        + '<button class="button button--danger" type="submit" data-test-id="identity-account-revoke">'
        + (family.id === current ? 'Sign out this session' : family.kind === 'program' ? 'Revoke program and all descendants' : 'Revoke session and all branches') + '</button></form>') + '</article>';
  }

  private async show(token: string, query: URLSearchParams): Promise<Response> {
    const paginationKeys = ['beforeAt', 'beforeId'];
    const presetKeys = ['preset', 'project', 'label', 'expires'];
    const keys = [...query.keys()];
    if (keys.some((key) => query.getAll(key).length !== 1)) throw new IdentityError('INVALID_REQUEST');
    const hasPagination = keys.some((key) => paginationKeys.includes(key));
    const hasPreset = keys.some((key) => presetKeys.includes(key));
    if (hasPagination && hasPreset) throw new IdentityError('INVALID_REQUEST');
    if (keys.some((key) => !paginationKeys.includes(key) && !presetKeys.includes(key))) throw new IdentityError('INVALID_REQUEST');
    let before: IIdentityAccountCursor | undefined;
    if (hasPagination) {
      if (query.size !== 2 || !/^\d+$/.test(query.get('beforeAt') ?? '')) throw new IdentityError('INVALID_REQUEST');
      before = { createdAt: Number(query.get('beforeAt')), id: query.get('beforeId') ?? '' };
    }
    const presetRaw = query.get('preset');
    const preset = presetRaw === null ? null : programKeyPresetOf(presetRaw);
    if (presetRaw !== null && !preset) throw new IdentityError('INVALID_REQUEST');
    const projectRaw = query.get('project');
    const project = projectRaw === null ? null : programProjectHintOf(projectRaw);
    if (projectRaw !== null && !project) throw new IdentityError('INVALID_REQUEST');
    const expiresRaw = query.get('expires');
    const expires = expiresRaw === null ? null : programKeyExpiryOf(expiresRaw);
    if (expiresRaw !== null && !expires) throw new IdentityError('INVALID_REQUEST');
    const labelRaw = query.get('label');
    if (labelRaw !== null && labelRaw !== '' && !AccessPassPolicy.text(labelRaw.trim(), 160)) throw new IdentityError('INVALID_REQUEST');

    const selectedExpiry: TProgramKeyExpiry = expires ?? preset?.defaultExpiry ?? 'never';
    const prefilledLabel = (labelRaw?.trim() || defaultLabelForPreset(preset, project));
    const view = await this.account.list(token, before);
    const section = (kind: 'session' | 'program', title: string, description: string, empty: string): string => {
      const items = view.items.filter((one) => one.kind === kind).map((one) => this.row(one, view.proof.sessionId)).join('');
      return '<section class="section" aria-labelledby="' + kind + '-heading"><h2 id="' + kind + '-heading">' + title + '</h2>'
        + '<p class="hint">' + description + '</p>' + (items || '<p class="panel">' + empty + '</p>') + '</section>';
    };
    const next = view.next ? '<div class="actions"><a class="button" rel="next" href="/account?beforeAt=' + view.next.createdAt
      + '&amp;beforeId=' + encodeURIComponent(view.next.id) + '">Older connections</a></div>' : '';
    const presetLink = (presetId: string | null): string => {
      const params = new URLSearchParams();
      if (presetId) params.set('preset', presetId);
      if (project) params.set('project', project);
      const qs = params.toString();
      return qs ? '/account?' + qs : '/account';
    };
    const presetLinks = PROGRAM_KEY_PRESETS.map((item) => '<a class="preset-pill' + (preset?.id === item.id ? ' preset-pill--active' : '') + '" href="' + escape(presetLink(item.id)) + '">'
      + escape(item.name) + '<span>' + escape(item.permissions.join(' + ')) + '</span></a>').join('')
      + '<a class="preset-pill preset-pill--quiet' + (!preset ? ' preset-pill--active' : '') + '" href="' + escape(presetLink(null)) + '">Custom</a>';
    const expiryOptions = PROGRAM_KEY_EXPIRY_OPTIONS.map((opt) => '<option value="' + escape(opt.value) + '"'
      + (opt.value === selectedExpiry ? ' selected' : '') + '>' + escape(opt.label) + '</option>').join('');
    const presetNotice = preset
      ? '<p class="notice" data-test-id="identity-account-preset-notice">Preset <strong>' + escape(preset.name) + '</strong>'
        + (project ? ' for project <code>' + escape(project) + '</code>' : '') + ': ' + escape(preset.description) + '</p>'
      : (project ? '<p class="notice">Project <code>' + escape(project) + '</code> will be opened on the next screen.</p>' : '');
    return identityPage('Sessions and program keys', '<p class="lead">Signed in as <strong>' + escape(view.person.login) + '</strong></p>'
      + '<section class="panel" aria-labelledby="key-heading"><h2 id="key-heading">Create a program key</h2>'
      + '<p>Pick a quick preset or choose custom permissions on the next screen.</p>'
      + '<div class="preset-bar" aria-label="Key presets">' + presetLinks + '</div>'
      + presetNotice
      + '<form method="post" action="/account/program/start">'
      + (preset ? '<input type="hidden" name="preset" value="' + escape(preset.id) + '">' : '')
      + (project ? '<input type="hidden" name="project" value="' + escape(project) + '">' : '')
      + '<div class="form-grid">'
      + '<label class="field">Label<input name="label" maxlength="160" required autocomplete="off" value="' + escape(prefilledLabel) + '" placeholder="e.g. GitHub Actions (my-site)"></label>'
      + '<label class="field">Expiration<select name="expires">' + expiryOptions + '</select></label>'
      + '</div>'
      + '<div class="actions"><button class="button button--primary" type="submit" data-test-id="identity-account-new-program">Review access</button></div></form>'
      + '<p class="hint">Connecting the CLI locally? Run <code>mosetta login</code> in your terminal.</p></section>'
      + section('session', 'Browser sessions', 'Last verified activity is sampled after a full identity check. Cached requests and successful actions are not counted individually.', 'No browser sessions on this page.')
      + section('program', 'Programs', 'Program keys stay active when you sign out of a browser session. Revoke them here to end their access.', 'No program connections on this page.') + next,
    { layout: 'account', privateAccount: true, originCheckedForm: true, navigation: '<nav class="navigation" aria-label="Account navigation">'
        + '<a class="button button--quiet" href="' + escape(this.home) + '">Projects</a>'
        + (before ? '<a class="button button--quiet" href="/account">Latest connections</a>' : '') + '</nav>' });
  }

  private async complete(request: Request, query: URLSearchParams, token: string): Promise<Response> {
    if ([...query.keys()].some((key) => !['state', 'code', 'error'].includes(key)) || [...query.keys()].some((key) => query.getAll(key).length !== 1)
      || query.has('code') === query.has('error') || query.has('error') && query.get('error') !== 'access_denied') throw new IdentityError('INVALID_REQUEST');
    const browser = await this.signIn.accountBrowser(request);
    if (!browser?.completeProgram) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const result = IdentityReplies.value(await browser.completeProgram(query.get('state') ?? '', query.get('code'), token));
    if (result.denied) return identityPage('Program connection cancelled', '<div class="actions"><a class="button" href="/account">Back to account</a></div>', { privateAccount: true });
    const isStatic = result.tokens.staticPass === true;
    const bundle = isStatic
      ? { issuer: result.issuer, client_id: result.clientId, token_type: 'Bearer', access_token: result.tokens.accessToken,
        access_expires_at: result.tokens.expiresAt, session_expires_at: result.tokens.sessionExpiresAt, static: true }
      : { issuer: result.issuer, client_id: result.clientId, token_type: 'Bearer', access_token: result.tokens.accessToken,
        refresh_token: result.tokens.refreshToken, access_expires_at: result.tokens.expiresAt, session_expires_at: result.tokens.sessionExpiresAt };
    const noExpiry = isNoExpirationSession(Math.floor(Date.now() / 1000), result.tokens.sessionExpiresAt);
    const expiryLabel = noExpiry ? 'Never (until revoked)' : instant(result.tokens.sessionExpiresAt);
    const oneLineJson = JSON.stringify(bundle);
    const usageHint = isStatic
      ? 'Paste this single-line token into your <code>MOSETTA_TOKEN</code> CI/CD secret. You can revoke it anytime from your Account page.'
      : 'The access pass lasts up to ten minutes. Refresh rotation does not extend the absolute connection end. Do not retry a refresh after an unknown response.';
    return identityPage('Copy your program key', '<p class="notice">This key is shown once. Copy it to a trusted credential store before leaving this page.</p>'
      + '<div class="key-card">'
      + '<div class="key-card__label"><span>' + (isStatic ? 'MOSETTA_TOKEN' : 'Access token') + '</span><span class="badge badge--active">' + (isStatic ? 'Static CI / API key' : 'OAuth bundle') + '</span></div>'
      + '<div class="key-row">'
      + '<input class="key-input" type="text" readonly value="' + escape(result.tokens.accessToken) + '" aria-label="Program token" data-test-id="identity-account-token-input">'
      + '<button class="button button--primary" type="button" data-copy-button data-copy-source="token" data-test-id="identity-account-copy-token">Copy token</button>'
      + '</div>'
      + '<div class="key-meta"><span><strong>Expires:</strong> ' + expiryLabel + '</span><span><strong>Client:</strong> <code>' + escape(result.clientId) + '</code></span></div>'
      + '</div>'
      + '<p class="hint">' + usageHint + '</p>'
      + '<details><summary>One-line JSON credentials</summary>'
      + '<pre data-test-id="identity-account-new-key">' + escape(oneLineJson) + '</pre>'
      + '<div class="actions"><button class="button" type="button" data-copy-button data-copy-source="json" data-test-id="identity-account-copy-json">Copy one-line JSON</button></div>'
      + '</details>'
      + '<div class="actions"><a class="button button--primary" href="/account">Done</a></div>',
    { layout: 'consent', privateAccount: true, script: keyCopyScript });
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!paths.has(url.pathname)) return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    const method = url.pathname === '/account' || url.pathname === '/account/program/callback' ? 'GET' : 'POST';
    if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method, 'cache-control': 'no-store' } });
    try {
      if (method === 'POST' && request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
      const token = await this.signIn.access(request);
      if (!token) return method === 'GET' && url.pathname === '/account'
        ? IdentityAccountHttp.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + url.pathname + url.search))
        : identityPage('Sign in again', '<div class="actions"><a class="button button--primary" href="/account">Continue to account</a></div>', { status: 401, privateAccount: true });
      const actor = await this.account.actor(token);
      if (url.pathname === '/account') return await this.show(token, url.searchParams);
      if (url.pathname === '/account/program/callback') return await this.complete(request, url.searchParams, token);
      if (url.search) throw new IdentityError('INVALID_REQUEST');
      const fields = await IdentityBodies.form(request, 4096);
      if (url.pathname === '/account/revoke') {
        if (Object.keys(fields).length !== 1 || fields.id === undefined) throw new IdentityError('INVALID_REQUEST');
        const revoked = await this.account.revoke(token, fields.id);
        if (!revoked) throw new IdentityError('FORBIDDEN');
        return IdentityAccountHttp.redirect(this.origin + (fields.id === actor.proof.sessionId ? '/signed-out' : '/account'), fields.id === actor.proof.sessionId);
      }
      const allowedStartFields = new Set(['label', 'preset', 'project', 'expires']);
      if (fields.label === undefined || Object.keys(fields).some((key) => !allowedStartFields.has(key))) throw new IdentityError('INVALID_REQUEST');
      const preset = fields.preset ? programKeyPresetOf(fields.preset) : null;
      if (fields.preset && !preset) throw new IdentityError('INVALID_REQUEST');
      const project = fields.project ? programProjectHintOf(fields.project) : null;
      if (fields.project && !project) throw new IdentityError('INVALID_REQUEST');
      const expires = fields.expires ? programKeyExpiryOf(fields.expires) : null;
      if (fields.expires && !expires) throw new IdentityError('INVALID_REQUEST');
      const browser = await this.signIn.accountBrowser(request);
      if (!browser?.prepareProgram) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const nextUrl = new URL(IdentityReplies.value(await browser.prepareProgram(fields.label.trim(), token)).authorizationUrl);
      if (preset) nextUrl.searchParams.set('preset', preset.id);
      if (project) nextUrl.searchParams.set('project', project);
      if (expires) nextUrl.searchParams.set('expires', expires);
      return IdentityAccountHttp.redirect(nextUrl.toString());
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return identityPage('Account operation did not finish', '<p class="notice notice--error">' + escape(failure.message)
        + '</p><p>If key creation had an unknown result, inspect the program list and revoke the uncertain connection. Start a new consent flow for a new key.</p>'
        + '<div class="actions"><a class="button button--primary" href="/account">Back to account</a></div>', { status: failure.status, privateAccount: true });
    }
  }
}
