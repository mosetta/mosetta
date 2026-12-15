import { IdentityBodies, IdentityError } from '@mosetta/identity';
import { AuthHttpProtocol } from '../http/httpProtocol';
import { escapeIdentityHtml, identityPage } from '../ui/identityPage';
import type { ILocalProof, LocalCredentials } from './localCredentials';

const LOGIN = '/start?return=%2Finvite';

function credentialsForm(invite: boolean, returnTo: string): Response {
  const title = invite ? 'Create your account' : 'Sign in';
  const action = invite ? '/invite' : '/login';
  const fields = '<label class="section field">Email<input type="email" name="email" maxlength="254" autocomplete="username" required></label>'
    + '<label class="section field">Password<input type="password" name="password" maxlength="256" required '
    + (invite ? 'minlength="12" autocomplete="new-password" aria-describedby="password-hint"></label>'
      + '<p class="hint" id="password-hint">Use at least 12 characters.</p>'
      : 'autocomplete="current-password"></label><input type="hidden" name="return" value="' + escapeIdentityHtml(returnTo) + '">');
  const buttons = '<div class="actions"><button type="submit" class="button button--primary">'
    + (invite ? 'Continue to invitation' : 'Sign in') + '</button>'
    + (invite ? '<a class="button" href="' + LOGIN + '">Sign in instead</a>' : '') + '</div>';
  return identityPage(title, '<form method="post" action="' + action + '">' + fields + buttons + '</form>', { originCheckedForm: true });
}

interface ILocalHttpOptions {
  readonly origin: string;
  readonly store: LocalCredentials;
  readonly clientIp?: (request: Request) => string | undefined;
  readonly complete: (proof: ILocalProof, target: string | null) => Promise<Response>;
}

export class LocalSignInHttp {
  constructor(private readonly options: ILocalHttpOptions) {}

  async invite(request: Request, secret: string): Promise<Response> {
    if (request.method === 'POST') return this.submit(request, secret);
    if (request.method !== 'GET') return AuthHttpProtocol.methodNotAllowed('GET, POST');
    if (!await this.options.store.canRegister(secret)) return AuthHttpProtocol.redirect(LOGIN, { status: 303 });
    return credentialsForm(true, '');
  }

  async handle(request: Request, url: URL, returnTo: string): Promise<Response> {
    if (url.pathname === '/start') {
      return request.method === 'GET' ? credentialsForm(false, returnTo) : AuthHttpProtocol.methodNotAllowed('GET');
    }
    if (url.pathname !== '/login') return new Response(null, { status: 404 });
    if (request.method !== 'POST') return AuthHttpProtocol.methodNotAllowed('POST');
    return this.submit(request);
  }

  private async submit(request: Request, secret?: string): Promise<Response> {
    const { store, clientIp, origin, complete } = this.options;
    if (request.headers.get('origin') !== origin || request.headers.has('authorization')) throw new IdentityError('FORBIDDEN');
    const form = await IdentityBodies.form(request, 16384);
    if (Object.keys(form).some((key) => key !== 'email' && key !== 'password' && (secret || key !== 'return'))) {
      throw new IdentityError('INVALID_REQUEST');
    }
    if (!await store.allowAttempt(clientIp?.(request) ?? 'unknown', form.email)) {
      const limited = identityPage('Too many attempts', '<p>Please try again in five minutes.</p>', { status: 429 });
      limited.headers.set('retry-after', '300');
      return limited;
    }
    if (secret) {
      if (!await store.canRegister(secret)) throw new IdentityError('FORBIDDEN');
      return complete(await store.register(secret, form.email, form.password), '/invite');
    }
    return complete(await store.verify(form.email, form.password), form.return ?? null);
  }
}
