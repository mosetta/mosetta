import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IdentityAccountManager, IIdentityAccountCursor, IIdentityAccountFamily } from '@mosetta/identity';
import { BROWSER_SESSION_COOKIE } from '@mosetta/server-action/core';
import { cookieHeader } from '../cookies/cookies';
import { escapeIdentityHtml as escape, identityPage, identityScopeLabel } from '../ui/identityPage';
import type { IdentitySignIn } from './signIn';
import { IdentityReplies } from '../transport/transport';

export const IDENTITY_ACCOUNT_PATH = '/account';
const paths = new Set(['/account', '/account/revoke', '/account/program/start', '/account/program/callback']);
const timestamp = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC' });
const instant = (seconds: number): string => {
  const date = new Date(seconds * 1000);
  return '<time datetime="' + date.toISOString() + '">' + escape(timestamp.format(date)) + '</time>';
};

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
    return '<article class="panel" data-test-id="identity-account-family" data-kind="' + family.kind + '">'
      + '<header class="family-heading"><h3>' + escape(family.label) + '</h3><div class="badges">'
      + (family.id === current ? '<span class="badge badge--current">This session</span>' : '')
      + '<span class="badge' + (ended ? '' : ' badge--active') + '">' + status + '</span></div></header>'
      + '<dl class="family-meta"><div><dt>Created</dt><dd>' + instant(family.createdAt) + '</dd></div>'
      + '<div><dt>Expires</dt><dd>' + instant(family.expiresAt) + '</dd></div>'
      + '<div><dt>Last fully verified identity</dt><dd>' + (family.lastVerifiedAtMs === null ? 'Not recorded' : instant(family.lastVerifiedAtMs / 1000)) + '</dd></div>'
      + (family.revokedAt === null ? '' : '<div><dt>Revoked</dt><dd>' + instant(family.revokedAt) + '</dd></div>') + '</dl>'
      + (family.clientId ? '<p class="hint">Client <code>' + escape(family.clientId) + '</code></p>' : '') + ceiling
      + (ended ? '' : '<form class="actions" method="post" action="/account/revoke"><input type="hidden" name="id" value="' + escape(family.id) + '">'
        + '<button class="button button--danger" type="submit" data-test-id="identity-account-revoke">'
        + (family.id === current ? 'Sign out this session' : family.kind === 'program' ? 'Revoke program and all descendants' : 'Revoke session and all branches') + '</button></form>') + '</article>';
  }

  private async show(token: string, query: URLSearchParams): Promise<Response> {
    if ([...query.keys()].some((key) => !['beforeAt', 'beforeId'].includes(key)) || [...query.keys()].some((key) => query.getAll(key).length !== 1)) throw new IdentityError('INVALID_REQUEST');
    let before: IIdentityAccountCursor | undefined;
    if (query.size) {
      if (query.size !== 2 || !/^\d+$/.test(query.get('beforeAt') ?? '')) throw new IdentityError('INVALID_REQUEST');
      before = { createdAt: Number(query.get('beforeAt')), id: query.get('beforeId') ?? '' };
    }
    const view = await this.account.list(token, before);
    const section = (kind: 'session' | 'program', title: string, description: string, empty: string): string => {
      const items = view.items.filter((one) => one.kind === kind).map((one) => this.row(one, view.proof.sessionId)).join('');
      return '<section class="section" aria-labelledby="' + kind + '-heading"><h2 id="' + kind + '-heading">' + title + '</h2>'
        + '<p class="hint">' + description + '</p>' + (items || '<p class="panel">' + empty + '</p>') + '</section>';
    };
    const next = view.next ? '<div class="actions"><a class="button" rel="next" href="/account?beforeAt=' + view.next.createdAt
      + '&amp;beforeId=' + encodeURIComponent(view.next.id) + '">Older connections</a></div>' : '';
    return identityPage('Sessions and program keys', '<p class="lead">Signed in as <strong>' + escape(view.person.login) + '</strong></p>'
      + '<section class="panel" aria-labelledby="key-heading"><h2 id="key-heading">Create a program key</h2>'
      + '<p>Select the projects, scopes and operations this key can access on the next screen.</p>'
      + '<form class="form-row" method="post" action="/account/program/start"><label class="field">Label'
      + '<input name="label" maxlength="160" required autocomplete="off"></label>'
      + '<button class="button button--primary" type="submit" data-test-id="identity-account-new-program">Review access</button></form>'
      + '<p class="hint">Connecting the CLI? Run <code>mosetta login</code> in your terminal.</p></section>'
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
    const bundle = { issuer: result.issuer, client_id: result.clientId, token_type: 'Bearer', access_token: result.tokens.accessToken,
      refresh_token: result.tokens.refreshToken, access_expires_at: result.tokens.expiresAt, session_expires_at: result.tokens.sessionExpiresAt };
    return identityPage('Copy your program key', '<p class="notice">This key is shown once. Copy the JSON below to a trusted credential store before leaving this page.</p>'
      + '<pre data-test-id="identity-account-new-key">' + escape(JSON.stringify(bundle, null, 2)) + '</pre>'
      + '<p class="hint">The access pass lasts up to ten minutes. Refresh rotation does not extend the absolute connection end. Do not retry a refresh after an unknown response.</p>'
      + '<div class="actions"><a class="button button--primary" href="/account">Done</a></div>', { layout: 'consent', privateAccount: true });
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
        ? IdentityAccountHttp.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + '/account'))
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
      if (Object.keys(fields).length !== 1 || fields.label === undefined) throw new IdentityError('INVALID_REQUEST');
      const browser = await this.signIn.accountBrowser(request);
      if (!browser?.prepareProgram) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return IdentityAccountHttp.redirect(IdentityReplies.value(await browser.prepareProgram(fields.label.trim(), token)).authorizationUrl);
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return identityPage('Account operation did not finish', '<p class="notice notice--error">' + escape(failure.message)
        + '</p><p>If key creation had an unknown result, inspect the program list and revoke the uncertain connection. Start a new consent flow for a new key.</p>'
        + '<div class="actions"><a class="button button--primary" href="/account">Back to account</a></div>', { status: failure.status, privateAccount: true });
    }
  }
}
