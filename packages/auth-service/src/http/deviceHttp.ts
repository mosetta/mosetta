import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IdentityDeviceAuthorizations } from '@mosetta/identity';
import { escapeIdentityHtml, identityPage } from '../ui/identityPage';

/** Public code entry and Root-owned completion; all consent remains on /authorize. */
export class IdentityDeviceHttp {
  constructor(
    private readonly origin: string,
    private readonly devices: IdentityDeviceAuthorizations,
    private readonly clientIp?: (request: Request) => string | undefined,
  ) {}

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!['/device', '/device/complete'].includes(url.pathname)) return null;
    if (url.origin !== this.origin) return new Response(null, { status: 404 });
    try {
      if (url.pathname === '/device/complete') {
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
        if ([...url.searchParams.keys()].some((one) => !['state', 'code', 'error'].includes(one) || url.searchParams.getAll(one).length !== 1)
          || url.searchParams.has('code') === url.searchParams.has('error')
          || url.searchParams.has('error') && url.searchParams.get('error') !== 'access_denied') throw new IdentityError('INVALID_REQUEST');
        await this.devices.complete(url.searchParams.get('state') ?? '', url.searchParams.get('code'));
        return identityPage(url.searchParams.has('error') ? 'Device connection declined' : 'Device connection finished',
          '<p class="lead">Return to your terminal. You can close this page.</p>');
      }
      if (request.method === 'GET') {
        if ([...url.searchParams.keys()].some((one) => one !== 'user_code' || url.searchParams.getAll(one).length !== 1)) throw new IdentityError('INVALID_REQUEST');
        const code = url.searchParams.get('user_code') ?? '';
        if (code && !/^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i.test(code)) throw new IdentityError('INVALID_REQUEST');
        return identityPage('Connect Mosetta CLI', '<p class="lead">Enter the code shown in your terminal.</p>'
          + '<form method="post" action="/device"><div class="form-row"><label class="field">Device code'
          + '<input class="device-code" name="user_code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false"'
          + ' required placeholder="ABCD-EFGH" value="' + escapeIdentityHtml(code) + '"></label>'
          + '<button class="button button--primary" type="submit">Continue</button></div></form>', { originCheckedForm: true });
      }
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
      if (request.headers.get('origin') !== this.origin) throw new IdentityError('FORBIDDEN');
      const input = await IdentityBodies.form(request, 1024);
      if (Object.keys(input).some((one) => one !== 'user_code')) throw new IdentityError('INVALID_REQUEST');
      return new Response(null, { status: 302, headers: { location: await this.devices.verification(input.user_code,
        (this.clientIp ? this.clientIp(request) : request.headers.get('cf-connecting-ip')) ?? 'unknown'), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
    } catch (error) {
      const failed = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return identityPage('Device connection did not finish', '<p class="lead">Return to the terminal and start a new login.</p>', { status: failed.status });
    }
  }
}
