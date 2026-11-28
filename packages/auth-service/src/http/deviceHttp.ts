import { Errors } from '@mosetta/core';
import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IdentityDeviceAuthorizations } from '@mosetta/identity';
import { AuthErrorBoundary } from '../errors';
import { escapeIdentityHtml, identityPage } from '../ui/identityPage';
import { AuthHttpProtocol } from './httpProtocol';

const COMPLETE_QUERY_KEYS = new Set(['state', 'code', 'error']);
const FORM_QUERY_KEYS = new Set(['user_code']);
const USER_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i;

/** Public code entry and Root-owned completion; all consent remains on /authorize. */
export class IdentityDeviceHttp {
  constructor(
    private readonly origin: string,
    private readonly devices: IdentityDeviceAuthorizations,
    private readonly clientIp?: (request: Request) => string | undefined,
  ) {}

  private async handleComplete(request: Request, query: URLSearchParams): Promise<Response> {
    if (request.method !== 'GET') return AuthHttpProtocol.methodNotAllowed('GET');
    if (
      !AuthHttpProtocol.hasUniqueKeys(query, COMPLETE_QUERY_KEYS)
      || query.has('code') === query.has('error')
      || (query.has('error') && query.get('error') !== 'access_denied')
    ) {
      throw new IdentityError('INVALID_REQUEST');
    }
    await this.devices.complete(query.get('state') ?? '', query.get('code'));
    return identityPage(
      query.has('error') ? 'Device connection declined' : 'Device connection finished',
      '<p class="lead">Return to your terminal. You can close this page.</p>',
    );
  }

  private renderForm(query: URLSearchParams): Response {
    if (!AuthHttpProtocol.hasUniqueKeys(query, FORM_QUERY_KEYS)) throw new IdentityError('INVALID_REQUEST');
    const code = query.get('user_code') ?? '';
    if (code && !USER_CODE_PATTERN.test(code)) throw new IdentityError('INVALID_REQUEST');
    return identityPage(
      'Connect Mosetta CLI',
      '<p class="lead">Enter the code shown in your terminal.</p>'
      + '<form method="post" action="/device"><div class="form-row"><label class="field">Device code'
      + '<input class="device-code" name="user_code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false"'
      + ' required placeholder="ABCD-EFGH" value="' + escapeIdentityHtml(code) + '"></label>'
      + '<button class="button button--primary" type="submit">Continue</button></div></form>',
      { originCheckedForm: true },
    );
  }

  private async submitCode(request: Request): Promise<Response> {
    if (request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
    const input = await IdentityBodies.form(request, 1024);
    if (Object.keys(input).some((one) => one !== 'user_code')) throw new IdentityError('INVALID_REQUEST');
    const ip = (this.clientIp ? this.clientIp(request) : request.headers.get('cf-connecting-ip')) ?? 'unknown';
    return AuthHttpProtocol.redirect(await this.devices.verification(input.user_code, ip));
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname !== '/device' && url.pathname !== '/device/complete') return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404 });
    try {
      if (url.pathname === '/device/complete') return await this.handleComplete(request, url.searchParams);
      if (request.method === 'GET') return this.renderForm(url.searchParams);
      if (request.method !== 'POST') return AuthHttpProtocol.methodNotAllowed('GET, POST');
      return await this.submitCode(request);
    } catch (error) {
      const failed = AuthErrorBoundary.toFailure(Errors.toError(error));
      return identityPage(
        'Device connection did not finish',
        '<p class="lead">Return to the terminal and start a new login.</p>',
        { status: failed.status },
      );
    }
  }
}
