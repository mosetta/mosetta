import { Errors } from '@mosetta/core';
import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { SqlProjectInvitations } from '@mosetta/tenancy';
import { AuthCookies } from '../cookies/cookies';
import { AuthErrorBoundary } from '../errors';
import { escapeIdentityHtml as escape, identityPage } from '../ui/identityPage';
import { AuthHttpProtocol } from './httpProtocol';
import { InvitationCommands } from './invitationCommands';
import type { IdentitySignIn } from './signIn';

const INVITATION_COOKIE = '__Host-mosetta-invitation';
const NO_STORE_NO_REFERRER = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const ACCEPT_FORM_KEYS = new Set(['id', 'revision', 'receiverId']);

const invitationCookie = (secret: string, clear = false): string => `${INVITATION_COOKIE}=${secret}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${clear ? 0 : 1800}`;

/** Public issuer controller. Explicit bearer selection always wins over an ambient browser cookie. */
export class IdentityInvitationHttp {
  constructor(
    private readonly origin: string,
    private readonly runtime: (token: string) => SqlProjectInvitations,
    private readonly signIn?: Pick<IdentitySignIn, 'access' | 'local'>,
  ) {}

  private async access(request: Request): Promise<string | null> {
    if (request.headers.has('authorization')) {
      return AuthHttpProtocol.extractBearerToken(request);
    }
    return this.signIn ? this.signIn.access(request) : null;
  }

  private async api(request: Request, url: URL): Promise<Response> {
    // API calls have no cookie fallback. The project is a selector, checked against real current roles.
    if (!request.headers.has('authorization')) throw new IdentityError('INVALID_PASS');
    const token = await this.access(request);
    if (!token) throw new IdentityError('INVALID_PASS');
    const invitations = this.runtime(token);
    const projectId = url.searchParams.get('projectId') ?? '';
    if (request.method === 'GET') return AuthHttpProtocol.json(200, await invitations.list(projectId), NO_STORE_NO_REFERRER);
    if (request.method !== 'POST') return AuthHttpProtocol.methodNotAllowed('GET, POST', NO_STORE_NO_REFERRER);
    const input = await IdentityBodies.json(request);
    const result = await InvitationCommands.execute({ invitations, projectId, input, origin: this.origin });
    return AuthHttpProtocol.json(200, result, NO_STORE_NO_REFERRER);
  }

  private captureSecret(url: URL): Response {
    const secret = url.searchParams.get('secret');
    if (
      !AuthHttpProtocol.isOpaqueToken(secret)
      || [...url.searchParams.keys()].length !== 1
      || url.searchParams.getAll('secret').length !== 1
    ) {
      throw new IdentityError('INVALID_REQUEST');
    }
    // The raw capability never enters OIDC return_to, SQL, an HTML form or a Referer.
    return AuthHttpProtocol.redirect(this.origin + '/invite', {
      status: 303,
      cookies: [invitationCookie(secret)],
    });
  }

  private async renderInvitationView(invitations: SqlProjectInvitations, secret: string): Promise<Response> {
    const view = await invitations.view(secret);
    const fields = `<input type="hidden" name="id" value="${escape(view.id)}"><input type="hidden" name="revision" value="${view.revision}"><input type="hidden" name="receiverId" value="${escape(view.receiverId)}">`;
    const body = '<section class="section" aria-labelledby="invitation-roles"><h2 id="invitation-roles">Project roles</h2><ul class="list">'
      + view.roles.map((role) => '<li>' + escape(role.title) + '</li>').join('') + '</ul></section>'
      + (view.state === 'pending'
        ? '<form class="actions" method="post" action="/invite">' + fields
          + '<button class="button button--primary" type="submit">Accept project roles</button></form>'
        : '<p class="notice">This invitation is ' + escape(view.state) + '.</p>');
    return identityPage('Join ' + view.projectTitle, body, { originCheckedForm: view.state === 'pending' });
  }

  private async acceptInvitation(request: Request, invitations: SqlProjectInvitations, secret: string): Promise<Response> {
    if (request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
    const form = await IdentityBodies.form(request, 4096);
    const keys = Object.keys(form);
    if (keys.length !== 3 || keys.some((key) => !ACCEPT_FORM_KEYS.has(key)) || !/^\d+$/.test(form.revision)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    await invitations.accept(secret, { id: form.id, revision: Number(form.revision), receiverId: form.receiverId });
    const response = identityPage('Invitation accepted', '<p class="lead">Your project roles are ready. Return to the project to continue.</p>');
    response.headers.set('set-cookie', invitationCookie('', true));
    return response;
  }

  private async browser(request: Request, url: URL): Promise<Response> {
    if (request.method === 'GET' && url.searchParams.has('secret')) return this.captureSecret(url);
    if (url.search) throw new IdentityError('INVALID_REQUEST');
    const secrets = AuthCookies.values(request, INVITATION_COOKIE);
    if (secrets.length !== 1 || !AuthHttpProtocol.isOpaqueToken(secrets[0])) throw new IdentityError('INVALID_REQUEST');
    const token = await this.access(request);
    if (!token) {
      if (this.signIn?.local) return this.signIn.local.invite(request, secrets[0]);
      return AuthHttpProtocol.redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + '/invite'), { status: 303 });
    }
    const invitations = this.runtime(token);
    if (request.method === 'GET') return this.renderInvitationView(invitations, secrets[0]);
    if (request.method !== 'POST') return AuthHttpProtocol.methodNotAllowed('GET, POST', NO_STORE_NO_REFERRER);
    return this.acceptInvitation(request, invitations, secrets[0]);
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.origin !== this.origin || (url.pathname !== '/invite' && url.pathname !== '/v1/invitations')) return null;
    try {
      return url.pathname === '/invite' ? await this.browser(request, url) : await this.api(request, url);
    } catch (error) {
      const normalized = Errors.toError(error);
      if (url.pathname !== '/invite') {
        return AuthErrorBoundary.toJsonResponse(normalized, NO_STORE_NO_REFERRER);
      }
      const failure = AuthErrorBoundary.toFailure(normalized);
      return identityPage(
        'Invitation did not finish',
        '<p class="notice notice--error">' + escape(failure.message) + '</p><p>Reload the invitation before trying again.</p>',
        { status: failure.status },
      );
    }
  }
}
