import { IdentityBodies, IdentityError, IdentityRedirects } from '@mosetta/identity';
import type { IIdentityAuthorizationRequest, IdentityAuthorizationService } from '@mosetta/identity';
import { consentChoices, consentPickerScript } from '../ui/consentPicker';
import { escapeIdentityHtml as escape, identityPage } from '../ui/identityPage';
import type { IdentitySignIn } from './signIn';

/** Root-only consent UI. Browser branches are created privately; public inputs always describe a program. */
export class IdentityAuthorizeHttp {
  constructor(private readonly origin: string, private readonly signIn: Pick<IdentitySignIn, 'access'>,
    private readonly authorization: IdentityAuthorizationService) {
    if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
  }

  private static redirect(location: string): Response {
    return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }

  private async begin(query: URLSearchParams): Promise<Response> {
    const fields = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope'];
    for (const key of query.keys()) if (!fields.includes(key) || query.getAll(key).length !== 1) throw new IdentityError('INVALID_REQUEST');
    if (query.get('response_type') !== 'code' || query.get('code_challenge_method') !== 'S256' || query.get('scope')) throw new IdentityError('INVALID_REQUEST');
    const request = await this.authorization.programRequest({ clientId: query.get('client_id') ?? '', redirectUri: query.get('redirect_uri') ?? '',
      challenge: query.get('code_challenge') ?? '', state: query.get('state') ?? '',
      ...(query.has('resource') ? { resource: query.get('resource')! } : {}) });
    return IdentityAuthorizeHttp.redirect(this.origin + '/authorize?request=' + request.nonce);
  }

  private consent(nonce: string, request: IIdentityAuthorizationRequest, missingSelection = false): Response {
    const templates = request.view?.templates ?? [];
    return identityPage('Connect ' + request.label, '<p class="lead">This application can act on your behalf with the access you grant here.</p>'
      + '<p class="hint">Returns to <code>' + escape(new URL(request.redirectUri).origin) + '</code></p>'
      + '<form method="post" action="/authorize"><input type="hidden" name="request" value="' + escape(nonce) + '">'
      + (missingSelection ? '<p class="notice notice--error" role="alert">Select a role or at least one operation to grant access.</p>' : '')
      + (templates.length ? consentChoices(templates) : '<p class="notice">You have no access you can grant for this resource.</p>')
      + '<p class="hint">New projects, scopes and permissions will require new consent, except sites created by this connection if you grant <code>site.create</code>. You can revoke this connection later.</p>'
      + '<div class="actions">' + (templates.length ? '<button class="button button--primary" type="submit" name="decision" value="approve" data-test-id="identity-consent-approve-button">Grant access</button>' : '')
      + '<button class="button" type="submit" name="decision" value="deny" data-test-id="identity-consent-deny-button">Deny</button></div></form>',
    { layout: 'consent', originCheckedForm: true, status: missingSelection ? 400 : 200, script: templates.length ? consentPickerScript : undefined });
  }

  private async show(request: Request, query: URLSearchParams): Promise<Response> {
    if (!query.has('request')) return this.begin(query);
    if ([...query.keys()].length !== 1 || query.getAll('request').length !== 1) throw new IdentityError('INVALID_REQUEST');
    const nonce = query.get('request')!;
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw new IdentityError('INVALID_REQUEST');
    const token = await this.signIn.access(request);
    if (!token) return IdentityAuthorizeHttp.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + '/authorize?request=' + nonce));
    const held = await this.authorization.view(nonce, token);
    if (held.mode === 'browser') return IdentityAuthorizeHttp.redirect(await this.authorization.approve(nonce, token, []));
    return this.consent(nonce, held);
  }

  private async confirm(request: Request): Promise<Response> {
    const started = Date.now();
    let phase = 'form';
    try {
      if (request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
      const fields = await IdentityBodies.form(request, 16_384);
      if (Object.keys(fields).some((key) => !['request', 'decision'].includes(key) && !/^template\.(0|[1-9]\d{0,2})$/.test(key) && !/^permission\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,3})$/.test(key))
        || !['approve', 'deny'].includes(fields.decision)) throw new IdentityError('INVALID_REQUEST');
      phase = 'session';
      const token = await this.signIn.access(request);
      if (!token) throw new IdentityError('INVALID_PASS');
      phase = 'request';
      const held = await this.authorization.confirmation(fields.request, token);
      if (held.mode !== 'program') throw new IdentityError('INVALID_REQUEST');
      phase = 'selection';
      const selected: string[] = [];
      for (const key of Object.keys(fields).filter((one) => one.startsWith('template.'))) {
        const template = held.view?.templates[Number(key.slice('template.'.length))];
        if (!template || fields[key] !== 'yes') throw new IdentityError('INVALID_REQUEST');
        selected.push(template.id);
      }
      const operations = Object.keys(fields).filter((key) => key.startsWith('permission.')).map((key) => {
        const [, template, index] = key.split('.');
        if (fields[key] !== 'yes' || !held.view?.templates[Number(template)]?.may[Number(index)]) throw new IdentityError('INVALID_REQUEST');
        return { template: Number(template), index: Number(index) };
      });
      if (fields.decision === 'approve' && selected.length === 0 && operations.length === 0) return this.consent(fields.request, held, true);
      phase = 'decision';
      return IdentityAuthorizeHttp.redirect(fields.decision === 'deny'
        ? await this.authorization.deny(fields.request, token) : await this.authorization.approve(fields.request, token, selected, operations));
    } catch (error) {
      console.warn('Connection confirmation rejected', { phase,
        code: error instanceof IdentityError ? error.code : 'IDENTITY_UNAVAILABLE', elapsedMs: Date.now() - started });
      throw error;
    }
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname !== '/authorize') return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404 });
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST', 'cache-control': 'no-store' } });
    try {
      return request.method === 'GET' ? await this.show(request, url.searchParams) : await this.confirm(request);
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return identityPage('Connection did not finish', '<p class="notice notice--error">' + escape(failure.message)
        + '</p><p>Return to the application and start a new connection.</p>', { status: failure.status });
    }
  }
}
