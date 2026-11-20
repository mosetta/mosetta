import { invitationCommand } from './invitationCommands';
import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { SqlProjectInvitations } from '@mosetta/tenancy';
import { cookieValues } from '../cookies/cookies';
import { escapeIdentityHtml as escape, identityPage } from '../ui/identityPage';
import type { IdentitySignIn } from './signIn';

const COOKIE = '__Host-mosetta-invitation';
const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const redirect = (to: string, cookie?: string) => new Response(null, { status: 303, headers: { ...headers, location: to, ...(cookie ? { 'set-cookie': cookie } : {}) } });
const cookie = (secret: string, clear = false) => `${COOKIE}=${secret}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${clear ? 0 : 1800}`;
/** Public issuer controller. Explicit bearer selection always wins over an ambient browser cookie. */
export class IdentityInvitationHttp {
  constructor(private readonly origin: string, private readonly runtime: (token: string) => SqlProjectInvitations,
    private readonly signIn?: Pick<IdentitySignIn, 'access'>) {}

  private async access(request: Request): Promise<string | null> {
    if (request.headers.has('authorization')) {
      const match = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '');
      if (!match) throw new IdentityError('INVALID_PASS');
      return match[1];
    }
    return this.signIn ? this.signIn.access(request) : null;
  }

  private async api(request: Request, url: URL): Promise<Response> {
    // API calls have no cookie fallback. The project is a selector, checked against real current roles.
    if (!request.headers.has('authorization')) throw new IdentityError('INVALID_PASS');
    const token = await this.access(request);
    if (!token) throw new IdentityError('INVALID_PASS');
    const here = this.runtime(token);
    const projectId = url.searchParams.get('projectId') ?? '';
    if (request.method === 'GET') return Response.json(await here.list(projectId), { headers });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } });
    const body = await IdentityBodies.json(request);
    return Response.json(await invitationCommand(here, projectId, body, this.origin), { headers });
  }

  private async browser(request: Request, url: URL): Promise<Response> {
    if (request.method === 'GET' && url.searchParams.has('secret')) {
      const secret = url.searchParams.get('secret');
      if (!opaque(secret) || [...url.searchParams.keys()].length !== 1 || url.searchParams.getAll('secret').length !== 1) throw new IdentityError('INVALID_REQUEST');
      // The raw capability never enters OIDC return_to, SQL, an HTML form or a Referer.
      return redirect(this.origin + '/invite', cookie(secret));
    }
    if (url.search) throw new IdentityError('INVALID_REQUEST');
    const secrets = cookieValues(request, COOKIE);
    if (secrets.length !== 1 || !opaque(secrets[0])) throw new IdentityError('INVALID_REQUEST');
    const token = await this.access(request);
    if (!token) return redirect(this.origin + '/start?return=' + encodeURIComponent(this.origin + '/invite'));
    const here = this.runtime(token);
    if (request.method === 'GET') {
      const view = await here.view(secrets[0]);
      const fields = `<input type="hidden" name="id" value="${escape(view.id)}"><input type="hidden" name="revision" value="${view.revision}"><input type="hidden" name="receiverId" value="${escape(view.receiverId)}">`;
      return identityPage('Join ' + view.projectTitle,
        '<section class="section" aria-labelledby="invitation-roles"><h2 id="invitation-roles">Project roles</h2><ul class="list">'
        + view.roles.map((role) => '<li>' + escape(role.title) + '</li>').join('') + '</ul>'
        + '</section>' + (view.state === 'pending' ? '<form class="actions" method="post" action="/invite">' + fields
        + '<button class="button button--primary" type="submit">Accept project roles</button></form>'
          : '<p class="notice">This invitation is ' + escape(view.state) + '.</p>'), { originCheckedForm: view.state === 'pending' });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } });
    if (request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
    const form = await IdentityBodies.form(request, 4096);
    if (Object.keys(form).length !== 3 || Object.keys(form).some((key) => !['id', 'revision', 'receiverId'].includes(key)) || !/^\d+$/.test(form.revision)) throw new IdentityError('INVALID_REQUEST');
    await here.accept(secrets[0], { id: form.id, revision: Number(form.revision), receiverId: form.receiverId });
    const response = identityPage('Invitation accepted', '<p class="lead">Your project roles are ready. Return to the project to continue.</p>');
    response.headers.set('set-cookie', cookie('', true)); return response;
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.origin !== this.origin || !['/invite', '/v1/invitations'].includes(url.pathname)) return null;
    try {
      return url.pathname === '/invite' ? await this.browser(request, url) : await this.api(request, url);
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return url.pathname === '/invite' ? identityPage('Invitation did not finish', '<p class="notice notice--error">' + escape(failure.message)
        + '</p><p>Reload the invitation before trying again.</p>', { status: failure.status })
        : Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status, headers });
    }
  }
}
