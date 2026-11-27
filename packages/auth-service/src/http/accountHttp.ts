import { AccessPassPolicy, IdentityBodies, IdentityError } from '@mosetta/identity';
import type {
  IdentityAccountManager,
  IdentityAuthorizationService,
  IIdentityAccountCursor,
  IIdentityAccountFamily,
  IIdentityConsentTemplate,
  TProgramKeyExpiry,
} from '@mosetta/identity';
import type { IProjectAllowance } from '@mosetta/identity/authorization';
import { BROWSER_SESSION_COOKIE } from '@mosetta/server-action/core';
import { cookieHeader } from '../cookies/cookies';
import { consentChoices, consentPickerScript, decodeAllowanceValue, encodeAllowanceValue } from '../ui/consentPicker';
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
const getPaths = new Set(['/account', '/account/program/callback', '/account/program/edit']);
const postPaths = new Set(['/account/revoke', '/account/delete', '/account/clear-ended', '/account/program/start', '/account/program/edit']);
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

function projectDisplayName(projectId: string, projectNames: Readonly<Record<string, string>>): { readonly label: string; readonly title: string } {
  if (projectId === 'platform') return { label: 'Account', title: 'Platform account' };
  const known = projectNames[projectId];
  if (known) return { label: known, title: projectId };
  const short = projectId.length > 12 ? projectId.slice(0, 8) + '\u2026' : projectId;
  return { label: 'Deleted project (' + short + ')', title: projectId };
}

function renderCeiling(ceiling: readonly IProjectAllowance[] | null, projectNames: Readonly<Record<string, string>>): string {
  if (ceiling === null) return '';
  const groups = new Map<string, IProjectAllowance[]>();
  for (const one of ceiling) {
    let list = groups.get(one.projectId);
    if (!list) {
      list = [];
      groups.set(one.projectId, list);
    }
    list.push(one);
  }
  const blocks = Array.from(groups.entries()).map(([projectId, items]) => {
    const display = projectDisplayName(projectId, projectNames);
    const listItems = items.map((one) => '<li class="grant-project__item"><code>' + escape(one.permission) + '</code>'
      + '<span class="grant-project__scope">' + identityScopeLabel(one.scopeId) + '</span></li>').join('');
    return '<div class="grant-project">'
      + '<div class="grant-project__name" title="' + escape(display.title) + '">' + escape(display.label) + '</div>'
      + '<ul class="grant-project__list">' + listItems + '</ul></div>';
  }).join('');
  return '<details><summary>Access granted (' + ceiling.length + ')</summary><div class="grant-projects">' + blocks + '</div></details>';
}

/** Root-rendered personal account. No palette, project role or JavaScript receives account authority. */
export class IdentityAccountHttp {
  constructor(
    private readonly origin: string,
    private readonly home: string,
    private readonly signIn: Pick<IdentitySignIn, 'access' | 'accountBrowser'>,
    private readonly account: IdentityAccountManager,
    private readonly authorization?: IdentityAuthorizationService,
  ) {
    if (new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
  }

  private static redirect(location: string, clear = false): Response {
    const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    if (clear) headers.set('set-cookie', cookieHeader(BROWSER_SESSION_COOKIE, '', { maxAge: 0 }));
    return new Response(null, { status: 303, headers });
  }

  private isEnded(family: IIdentityAccountFamily): boolean {
    return family.revokedAt !== null || family.expiresAt <= Math.floor(Date.now() / 1000);
  }

  private row(family: IIdentityAccountFamily, current: string, projectNames: Readonly<Record<string, string>>): string {
    const ended = this.isEnded(family);
    const ceiling = renderCeiling(family.ceiling, projectNames);
    const status = ended ? (family.revokedAt === null ? 'Expired' : 'Revoked') : 'Active';
    const expiryHtml = isNoExpirationSession(family.createdAt, family.expiresAt)
      ? 'Never (until revoked)'
      : instant(family.expiresAt);
    const actionsHtml = ended
      ? '<div class="family-actions">'
        + '<form method="post" action="/account/delete"><input type="hidden" name="id" value="' + escape(family.id) + '">'
        + '<button class="button button--danger" type="submit" data-test-id="identity-account-delete">Delete</button></form></div>'
      : '<div class="family-actions">'
        + (family.kind === 'program' && this.authorization
          ? '<a class="button" href="/account/program/edit?id=' + encodeURIComponent(family.id) + '" data-test-id="identity-account-edit-access">Edit access</a>'
          : '')
        + '<form method="post" action="/account/revoke"><input type="hidden" name="id" value="' + escape(family.id) + '">'
        + '<button class="button button--danger" type="submit" data-test-id="identity-account-revoke">'
        + (family.id === current ? 'Sign out this session' : family.kind === 'program' ? 'Revoke key' : 'Revoke session') + '</button></form></div>';
    return '<article class="panel" data-test-id="identity-account-family" data-kind="' + family.kind + '">'
      + '<header class="family-heading"><h3>' + escape(family.label) + '</h3><div class="badges">'
      + (family.id === current ? '<span class="badge badge--current">This session</span>' : '')
      + '<span class="badge' + (ended ? '' : ' badge--active') + '">' + status + '</span></div></header>'
      + '<dl class="family-meta"><div><dt>Created</dt><dd>' + instant(family.createdAt) + '</dd></div>'
      + '<div><dt>Expires</dt><dd>' + expiryHtml + '</dd></div>'
      + '<div><dt>Last fully verified identity</dt><dd>' + (family.lastVerifiedAtMs === null ? 'Not recorded' : instant(family.lastVerifiedAtMs / 1000)) + '</dd></div>'
      + (family.revokedAt === null ? '' : '<div><dt>Revoked</dt><dd>' + instant(family.revokedAt) + '</dd></div>') + '</dl>'
      + (family.clientId ? '<p class="hint">Client <code>' + escape(family.clientId) + '</code></p>' : '') + ceiling
      + actionsHtml + '</article>';
  }

  private async show(token: string, query: URLSearchParams): Promise<Response> {
    const paginationKeys = ['beforeAt', 'beforeId'];
    const presetKeys = ['preset', 'project', 'label', 'expires'];
    const statusKeys = ['updated'];
    const keys = [...query.keys()];
    if (keys.some((key) => query.getAll(key).length !== 1)) throw new IdentityError('INVALID_REQUEST');
    const hasPagination = keys.some((key) => paginationKeys.includes(key));
    const hasPreset = keys.some((key) => presetKeys.includes(key));
    if (hasPagination && hasPreset) throw new IdentityError('INVALID_REQUEST');
    if (keys.some((key) => !paginationKeys.includes(key) && !presetKeys.includes(key) && !statusKeys.includes(key))) throw new IdentityError('INVALID_REQUEST');
    let before: IIdentityAccountCursor | undefined;
    if (hasPagination) {
      if (keys.filter((k) => paginationKeys.includes(k)).length !== 2 || !/^\d+$/.test(query.get('beforeAt') ?? '')) throw new IdentityError('INVALID_REQUEST');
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
    const updatedRaw = query.get('updated');
    if (updatedRaw !== null && updatedRaw !== '1') throw new IdentityError('INVALID_REQUEST');

    const selectedExpiry: TProgramKeyExpiry = expires ?? preset?.defaultExpiry ?? 'never';
    const prefilledLabel = (labelRaw?.trim() || defaultLabelForPreset(preset, project));
    const view = await this.account.list(token, before);
    const projectNames = view.projectNames ?? {};
    const section = (kind: 'session' | 'program', title: string, description: string, empty: string): string => {
      const subset = view.items.filter((one) => one.kind === kind);
      const endedCount = subset.filter((one) => this.isEnded(one)).length;
      const items = subset.map((one) => this.row(one, view.proof.sessionId, projectNames)).join('');
      const clearButton = endedCount > 0
        ? '<form method="post" action="/account/clear-ended"><input type="hidden" name="kind" value="' + kind + '">'
          + '<button class="button button--quiet" type="submit" data-test-id="identity-account-clear-ended">Clear ended (' + endedCount + ')</button></form>'
        : '';
      return '<section class="section" aria-labelledby="' + kind + '-heading">'
        + '<div class="section-header"><h2 id="' + kind + '-heading">' + title + '</h2>' + clearButton + '</div>'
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
      + '<a class="preset-pill preset-pill--quiet' + (!preset ? ' preset-pill--active' : '') + '" href="' + escape(presetLink(null)) + '">Custom<span>Choose on next screen</span></a>';
    const expiryOptions = PROGRAM_KEY_EXPIRY_OPTIONS.map((opt) => '<option value="' + escape(opt.value) + '"'
      + (opt.value === selectedExpiry ? ' selected' : '') + '>' + escape(opt.label) + '</option>').join('');
    const presetNotice = preset
      ? '<p class="notice" data-test-id="identity-account-preset-notice">Preset <strong>' + escape(preset.name) + '</strong>'
        + (project ? ' for project <code>' + escape(project) + '</code>' : '') + ': ' + escape(preset.description) + '</p>'
      : (project ? '<p class="notice">Project <code>' + escape(project) + '</code> will be opened on the next screen.</p>' : '');
    const updatedBanner = updatedRaw === '1'
      ? '<p class="notice notice--success" role="status" data-test-id="identity-account-updated">Program key access updated. Changes take effect within 10 seconds — no need to replace your token.</p>'
      : '';
    return identityPage('Sessions and program keys', '<p class="lead">Signed in as <strong>' + escape(view.person.login) + '</strong></p>'
      + updatedBanner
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
      + section('program', 'Programs', 'Program keys stay active when you sign out of a browser session. Edit their access or revoke them here.', 'No program connections on this page.') + next,
    { layout: 'account', privateAccount: true, originCheckedForm: true, navigation: '<nav class="navigation" aria-label="Account navigation">'
        + '<a class="button button--quiet" href="' + escape(this.home) + '">Projects</a>'
        + (before ? '<a class="button button--quiet" href="/account">Latest connections</a>' : '') + '</nav>' });
  }

  private renderEditPage(
    family: IIdentityAccountFamily,
    templates: readonly IIdentityConsentTemplate[],
    missingSelection = false,
  ): Response {
    return identityPage('Edit access for ' + family.label,
      '<p class="lead">Update the permissions this key can use without rotating your token.</p>'
      + '<p class="hint">Changes take effect within 10 seconds. Already-issued delegated sub-tokens are not widened.</p>'
      + '<form method="post" action="/account/program/edit">'
      + '<input type="hidden" name="id" value="' + escape(family.id) + '">'
      + (missingSelection ? '<p class="notice notice--error" role="alert">Select a role or at least one operation.</p>' : '')
      + (templates.length
        ? consentChoices(templates, { initialCeiling: family.ceiling, mode: 'explicit' })
        : '<p class="notice">You have no access you can grant.</p>')
      + '<div class="actions">'
      + (templates.length ? '<button class="button button--primary" type="submit" data-test-id="identity-account-save-access">Save access</button>' : '')
      + '<a class="button" href="/account">Cancel</a></div></form>',
      { layout: 'consent', privateAccount: true, originCheckedForm: true, status: missingSelection ? 400 : 200,
        script: templates.length ? consentPickerScript : undefined });
  }

  private async showEdit(token: string, query: URLSearchParams): Promise<Response> {
    if (!this.authorization) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const keys = [...query.keys()];
    if (keys.length !== 1 || keys[0] !== 'id' || query.getAll('id').length !== 1) throw new IdentityError('INVALID_REQUEST');
    const id = query.get('id')!;
    const family = await this.account.readProgram(token, id);
    if (!family || this.isEnded(family)) throw new IdentityError('FORBIDDEN');
    const templates = await this.authorization.templates(token);
    return this.renderEditPage(family, templates);
  }

  private async saveEdit(token: string, fields: Record<string, string>): Promise<Response> {
    if (!this.authorization) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const id = fields.id;
    if (!id || Object.keys(fields).some((key) => key !== 'id' && !/^role\.(0|[1-9]\d{0,2})$/.test(key) && !/^allow\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,3})$/.test(key))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const family = await this.account.readProgram(token, id);
    if (!family || this.isEnded(family)) throw new IdentityError('FORBIDDEN');
    const templates = await this.authorization.templates(token);
    const templateById = new Map(templates.map((one) => [one.id, one]));
    const allowedKeys = new Map<string, IProjectAllowance>();
    for (const template of templates) {
      for (const one of template.may) allowedKeys.set(encodeAllowanceValue(one), one);
    }
    const chosen: IProjectAllowance[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'id') continue;
      if (key.startsWith('role.')) {
        const template = templateById.get(value);
        if (!template) throw new IdentityError('INVALID_REQUEST');
        chosen.push(...template.may);
      } else if (key.startsWith('allow.')) {
        const parsed = decodeAllowanceValue(value);
        if (!parsed) throw new IdentityError('INVALID_REQUEST');
        const matched = allowedKeys.get(encodeAllowanceValue(parsed));
        if (!matched) throw new IdentityError('INVALID_REQUEST');
        chosen.push(matched);
      }
    }
    if (chosen.length === 0) return this.renderEditPage(family, templates, true);
    const verified = await this.authorization.verifyCeiling(token, chosen);
    const updated = await this.account.updateProgramCeiling(token, id, verified);
    if (!updated) throw new IdentityError('FORBIDDEN');
    return IdentityAccountHttp.redirect(this.origin + '/account?updated=1');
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
      ? 'Paste this single-line token into your <code>MOSETTA_TOKEN</code> CI/CD secret. You can edit its access or revoke it anytime from your Account page.'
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
    const allowGet = getPaths.has(url.pathname);
    const allowPost = postPaths.has(url.pathname);
    if (!allowGet && !allowPost) return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    const allowedMethods = [allowGet ? 'GET' : '', allowPost ? 'POST' : ''].filter(Boolean);
    if (!allowedMethods.includes(request.method)) {
      return new Response(null, { status: 405, headers: { allow: allowedMethods.join(', '), 'cache-control': 'no-store' } });
    }
    const isPost = request.method === 'POST';
    try {
      if (isPost && request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
      const token = await this.signIn.access(request);
      if (!token) return !isPost && (url.pathname === '/account' || url.pathname === '/account/program/edit')
        ? IdentityAccountHttp.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + url.pathname + url.search))
        : identityPage('Sign in again', '<div class="actions"><a class="button button--primary" href="/account">Continue to account</a></div>', { status: 401, privateAccount: true });
      const actor = await this.account.actor(token);
      if (!isPost && url.pathname === '/account') return await this.show(token, url.searchParams);
      if (!isPost && url.pathname === '/account/program/callback') return await this.complete(request, url.searchParams, token);
      if (!isPost && url.pathname === '/account/program/edit') return await this.showEdit(token, url.searchParams);
      if (url.search) throw new IdentityError('INVALID_REQUEST');
      const fields = await IdentityBodies.form(request, url.pathname === '/account/program/edit' ? 16_384 : 4096);
      if (url.pathname === '/account/revoke') {
        if (Object.keys(fields).length !== 1 || fields.id === undefined) throw new IdentityError('INVALID_REQUEST');
        const revoked = await this.account.revoke(token, fields.id);
        if (!revoked) throw new IdentityError('FORBIDDEN');
        return IdentityAccountHttp.redirect(this.origin + (fields.id === actor.proof.sessionId ? '/signed-out' : '/account'), fields.id === actor.proof.sessionId);
      }
      if (url.pathname === '/account/delete') {
        if (Object.keys(fields).length !== 1 || fields.id === undefined) throw new IdentityError('INVALID_REQUEST');
        const deleted = await this.account.dismiss(token, fields.id);
        if (!deleted) throw new IdentityError('FORBIDDEN');
        return IdentityAccountHttp.redirect(this.origin + '/account');
      }
      if (url.pathname === '/account/clear-ended') {
        if (Object.keys(fields).length !== 1 || (fields.kind !== 'session' && fields.kind !== 'program')) throw new IdentityError('INVALID_REQUEST');
        await this.account.dismissEnded(token, fields.kind);
        return IdentityAccountHttp.redirect(this.origin + '/account');
      }
      if (url.pathname === '/account/program/edit') {
        return await this.saveEdit(token, fields);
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
