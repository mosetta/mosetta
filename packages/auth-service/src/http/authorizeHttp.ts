import { Errors } from '@mosetta/core';
import { IdentityBodies, IdentityError, IdentityRedirects } from '@mosetta/identity';
import type { IIdentityAuthorizationRequest, IdentityAuthorizationService, TProgramKeyExpiry } from '@mosetta/identity';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import type { TPlatformTheme } from '@mosetta/ui/platform-theme';
import { AuthErrorBoundary } from '../errors';
import { consentChoices, consentPickerScript } from '../ui/consentPicker';
import { escapeIdentityHtml as escape, identityPage, identityTheme } from '../ui/identityPage';
import { PROGRAM_KEY_EXPIRY_OPTIONS, programApproveOptionsFor, programKeyExpiryOf, programKeyPresetOf, programProjectHintOf } from '../ui/keyPresets';
import type { TProgramKeyPresetId } from '../ui/keyPresets';
import { AuthHttpProtocol } from './httpProtocol';
import type { IdentitySignIn } from './signIn';

const BEGIN_QUERY_KEYS = new Set(['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope']);
const SHOW_QUERY_KEYS = new Set(['request', 'preset', 'project', 'expires']);
const CONFIRM_BASE_KEYS = new Set(['request', 'decision', 'expires']);
const TEMPLATE_FIELD_RE = /^template\.(0|[1-9]\d{0,2})$/;
const PERMISSION_FIELD_RE = /^permission\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,3})$/;
const SLOW_AUTHORIZE_MS = 3_000;

interface IConsentDisplayHints {
  readonly preset?: TProgramKeyPresetId | null;
  readonly project?: string | null;
  readonly expires?: TProgramKeyExpiry | null;
}

interface IConsentRenderOptions {
  readonly missingSelection?: boolean;
  readonly theme?: TPlatformTheme | null;
  readonly hints?: IConsentDisplayHints;
}

interface IParsedShowQuery {
  readonly nonce: string;
  readonly hints: IConsentDisplayHints;
}

interface IParsedConfirmSelection {
  readonly selected: string[];
  readonly operations: { readonly template: number; readonly index: number }[];
}

function parseOptionalQuery<T>(raw: string | null, parser: (value: string) => T | null): T | null {
  if (raw === null) return null;
  const parsed = parser(raw);
  if (!parsed) throw new IdentityError('INVALID_REQUEST');
  return parsed;
}

function parseShowQuery(query: URLSearchParams): IParsedShowQuery {
  if (!AuthHttpProtocol.hasUniqueKeys(query, SHOW_QUERY_KEYS)) throw new IdentityError('INVALID_REQUEST');
  const nonce = query.get('request');
  if (!AuthHttpProtocol.isOpaqueToken(nonce)) throw new IdentityError('INVALID_REQUEST');
  const preset = parseOptionalQuery(query.get('preset'), programKeyPresetOf);
  const project = parseOptionalQuery(query.get('project'), programProjectHintOf);
  const expires = parseOptionalQuery(query.get('expires'), programKeyExpiryOf);
  return { nonce, hints: { preset: preset?.id ?? null, project, expires } };
}

function validateConfirmFields(fields: Record<string, string>): void {
  const invalidKey = Object.keys(fields).some(
    (key) => !CONFIRM_BASE_KEYS.has(key) && !TEMPLATE_FIELD_RE.test(key) && !PERMISSION_FIELD_RE.test(key),
  );
  if (invalidKey || !['approve', 'deny'].includes(fields.decision)) {
    throw new IdentityError('INVALID_REQUEST');
  }
}

function parseConfirmSelection(
  fields: Record<string, string>,
  held: IIdentityAuthorizationRequest,
): IParsedConfirmSelection {
  const selected: string[] = [];
  for (const key of Object.keys(fields)) {
    if (!key.startsWith('template.')) continue;
    const template = held.view?.templates[Number(key.slice('template.'.length))];
    if (!template || fields[key] !== 'yes') throw new IdentityError('INVALID_REQUEST');
    selected.push(template.id);
  }
  const operations: { readonly template: number; readonly index: number }[] = [];
  for (const key of Object.keys(fields)) {
    if (!key.startsWith('permission.')) continue;
    const [, template, index] = key.split('.');
    if (fields[key] !== 'yes' || !held.view?.templates[Number(template)]?.may[Number(index)]) {
      throw new IdentityError('INVALID_REQUEST');
    }
    operations.push({ template: Number(template), index: Number(index) });
  }
  return { selected, operations };
}

/** Root-only consent UI. Browser branches are created privately; public inputs always describe a program. */
export class IdentityAuthorizeHttp {
  constructor(
    private readonly origin: string,
    private readonly signIn: Pick<IdentitySignIn, 'access'>,
    private readonly authorization: IdentityAuthorizationService,
  ) {
    if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
  }

  private async begin(query: URLSearchParams, timing: ServerTiming): Promise<Response> {
    if (
      !AuthHttpProtocol.hasUniqueKeys(query, BEGIN_QUERY_KEYS)
      || query.get('response_type') !== 'code'
      || query.get('code_challenge_method') !== 'S256'
      || query.get('scope')
    ) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const request = await timing.measure('begin', () => this.authorization.programRequest({
      clientId: query.get('client_id') ?? '',
      redirectUri: query.get('redirect_uri') ?? '',
      challenge: query.get('code_challenge') ?? '',
      state: query.get('state') ?? '',
      ...(query.has('resource') ? { resource: query.get('resource')! } : {}),
    }));
    return AuthHttpProtocol.redirect(this.origin + '/authorize?request=' + request.nonce);
  }

  private isAccountProgramCallback(redirectUri: string): boolean {
    return redirectUri === this.origin + '/account/program/callback';
  }

  private expirySelector(selected: TProgramKeyExpiry): string {
    const options = PROGRAM_KEY_EXPIRY_OPTIONS.map((opt) => '<option value="' + escape(opt.value) + '"'
      + (opt.value === selected ? ' selected' : '') + '>' + escape(opt.label) + '</option>').join('');
    return '<div class="expiry-box"><label class="field">Key expiration'
      + '<select name="expires" data-test-id="identity-consent-expires">' + options + '</select></label>'
      + '<p class="hint">Static keys can be pasted straight into <code>MOSETTA_TOKEN</code> in CI/CD and revoked immediately from your Account page.</p></div>';
  }

  private defaultExpiryFor(hints: IConsentDisplayHints): TProgramKeyExpiry {
    const presetObj = programKeyPresetOf(hints.preset ?? null);
    return hints.expires ?? presetObj?.defaultExpiry ?? 'never';
  }

  private consent(
    nonce: string,
    request: IIdentityAuthorizationRequest,
    options: IConsentRenderOptions = {},
  ): Response {
    const missingSelection = options.missingSelection ?? false;
    const hints = options.hints ?? {};
    const templates = request.view?.templates ?? [];
    const hasTemplates = templates.length > 0;
    const expiryHtml = hasTemplates && this.isAccountProgramCallback(request.redirectUri)
      ? this.expirySelector(this.defaultExpiryFor(hints))
      : '';
    const choicesHtml = hasTemplates
      ? consentChoices(templates, { preset: hints.preset, project: hints.project })
      : '<p class="notice">You have no access you can grant for this resource.</p>';
    const approveButton = hasTemplates
      ? '<button class="button button--primary" type="submit" name="decision" value="approve" data-test-id="identity-consent-approve-button">Grant access</button>'
      : '';
    const noticeHtml = missingSelection
      ? '<p class="notice notice--error" role="alert">Select a role or at least one operation to grant access.</p>'
      : '';
    return identityPage(
      'Connect ' + request.label,
      '<p class="lead">This application can act on your behalf with the access you grant here.</p>'
      + '<p class="hint">Returns to <code>' + escape(new URL(request.redirectUri).origin) + '</code></p>'
      + '<form method="post" action="/authorize"><input type="hidden" name="request" value="' + escape(nonce) + '">'
      + noticeHtml + choicesHtml + expiryHtml
      + '<p class="hint">New projects, scopes and permissions will require new consent, except sites created by this connection if you grant <code>site.create</code>. You can revoke this connection later.</p>'
      + '<div class="actions">' + approveButton
      + '<button class="button" type="submit" name="decision" value="deny" data-test-id="identity-consent-deny-button">Deny</button></div></form>',
      {
        layout: 'consent',
        theme: options.theme,
        originCheckedForm: true,
        status: missingSelection ? 400 : 200,
        script: hasTemplates ? consentPickerScript : undefined,
      },
    );
  }

  private async show(request: Request, query: URLSearchParams, timing: ServerTiming): Promise<Response> {
    if (!query.has('request')) return this.begin(query, timing);
    const { nonce, hints } = parseShowQuery(query);
    const token = await timing.measure('session', () => this.signIn.access(request));
    if (!token) {
      return AuthHttpProtocol.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + '/authorize?' + query.toString()));
    }
    const viewStart = Date.now();
    const held = await this.authorization.view(nonce, token);
    timing.add('view', Date.now() - viewStart, 'templates=' + (held.view?.templates.length ?? 0));
    if (held.mode === 'browser') {
      const location = await timing.measure('approve', () => this.authorization.approve(nonce, token, []));
      return AuthHttpProtocol.redirect(location);
    }
    return this.consent(nonce, held, { hints, theme: identityTheme(request) });
  }

  private resolveExpiry(fields: Record<string, string>, redirectUri: string): TProgramKeyExpiry | null {
    if (fields.expires === undefined) return null;
    if (!this.isAccountProgramCallback(redirectUri)) throw new IdentityError('INVALID_REQUEST');
    const expiry = programKeyExpiryOf(fields.expires);
    if (!expiry) throw new IdentityError('INVALID_REQUEST');
    return expiry;
  }

  private async confirm(request: Request, timing: ServerTiming): Promise<Response> {
    const started = Date.now();
    let phase = 'form';
    try {
      if (request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
      const fields = await IdentityBodies.form(request, 16_384);
      validateConfirmFields(fields);
      phase = 'session';
      const token = await timing.measure('session', () => this.signIn.access(request));
      if (!token) throw new IdentityError('INVALID_PASS');
      phase = 'request';
      const held = await timing.measure('request', () => this.authorization.confirmation(fields.request, token));
      if (held.mode !== 'program') throw new IdentityError('INVALID_REQUEST');
      const expiry = this.resolveExpiry(fields, held.redirectUri);
      phase = 'selection';
      const { selected, operations } = parseConfirmSelection(fields, held);
      if (fields.decision === 'approve' && selected.length === 0 && operations.length === 0) {
        return this.consent(fields.request, held, { missingSelection: true, hints: { expires: expiry }, theme: identityTheme(request) });
      }
      phase = 'decision';
      const location = await timing.measure('decision', () => (fields.decision === 'deny'
        ? this.authorization.deny(fields.request, token)
        : this.authorization.approve(fields.request, token, selected, operations, programApproveOptionsFor(expiry))));
      return AuthHttpProtocol.redirect(location);
    } catch (error) {
      console.warn('Connection confirmation rejected', {
        phase,
        code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE',
        elapsedMs: Date.now() - started,
      });
      throw error;
    }
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname !== '/authorize') return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404 });
    if (request.method !== 'GET' && request.method !== 'POST') {
      return AuthHttpProtocol.methodNotAllowed('GET, POST');
    }
    const started = Date.now();
    const timing = new ServerTiming();
    let response: Response;
    try {
      response = request.method === 'GET' ? await this.show(request, url.searchParams, timing) : await this.confirm(request, timing);
    } catch (error) {
      const failure = AuthErrorBoundary.toFailure(Errors.toError(error));
      response = identityPage(
        'Connection did not finish',
        '<p class="notice notice--error">' + escape(failure.message) + '</p><p>Return to the application and start a new connection.</p>',
        { status: failure.status, theme: identityTheme(request) },
      );
    }
    const elapsedMs = Date.now() - started;
    timing.add('authorize', elapsedMs);
    if (elapsedMs >= SLOW_AUTHORIZE_MS) {
      console.warn('Auth authorize slow', { method: request.method, status: response.status, elapsedMs, timing: timing.header() });
    }
    return withServerTiming(response, timing);
  }
}
