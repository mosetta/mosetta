import { ALL_SCOPES, COMMON_SCOPE } from '@mosetta/identity/authorization';
import { identityStyles } from './identityStyles';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };
export const escapeIdentityHtml = (value: string): string => value.replace(/[&<>"']/g, (one) => entities[one]);

export function identityScopeLabel(scopeId: string): string {
  if (scopeId === ALL_SCOPES) return 'Project-wide';
  if (scopeId === COMMON_SCOPE) return 'Common scope';
  return 'Scope <code>' + escapeIdentityHtml(scopeId) + '</code>';
}

// The cabinet's 4 × 4 mosaic for the seed "mosetta".
const mosaic = ['blue', 'purple', 'bare', 'teal', 'blue', 'purple', 'coral', 'bare', 'bare', 'purple', 'teal', 'yellow', 'purple', 'bare', 'yellow', 'coral']
  .map((cell) => '<i class="' + cell + '"></i>').join('');

interface IIdentityPageOptions {
  readonly layout?: 'compact' | 'consent' | 'account';
  readonly navigation?: string;
  readonly status?: number;
  readonly privateAccount?: boolean;
  readonly originCheckedForm?: boolean;
  readonly script?: string;
}

export function identityPage(title: string, body: string, options: IIdentityPageOptions = {}): Response {
  const styleNonce = crypto.randomUUID();
  const scriptNonce = options.script ? crypto.randomUUID() : null;
  const scriptPolicy = scriptNonce ? `'nonce-${scriptNonce}'` : '\'none\'';
  const layout = options.layout ?? 'compact';
  const heading = escapeIdentityHtml(title);
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // Keep Origin on form submissions and allow authorization redirects after the POST.
    'referrer-policy': options.originCheckedForm ? 'same-origin' : 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src ${scriptPolicy}; style-src 'nonce-${styleNonce}'; base-uri 'none'; frame-ancestors 'none'`
      + (options.originCheckedForm ? '' : '; form-action \'self\''),
    'x-frame-options': 'DENY',
  };
  if (options.privateAccount) {
    headers['cache-control'] = 'no-store, max-age=0';
    headers.pragma = 'no-cache';
    headers['cross-origin-resource-policy'] = 'same-origin';
  }
  return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow">'
    + '<title>' + heading + ' · Mosetta</title><style nonce="' + styleNonce + '">' + identityStyles + '</style></head>'
    + '<body><div class="shell shell--' + layout + '"><header class="topbar">'
    + '<div class="brand"><span class="mosaic" aria-hidden="true">' + mosaic + '</span>mosetta</div>' + (options.navigation ?? '') + '</header>'
    + '<main class="main"><h1>' + heading + '</h1>' + body + '</main></div>'
    + (scriptNonce ? '<script nonce="' + scriptNonce + '">' + options.script + '</script>' : '')
    + '</body></html>', { status: options.status ?? 200, headers });
}

export function signedOutPage(signIn: string): Response {
  return identityPage('Signed out', '<p class="lead">Your Mosetta session has ended.</p>'
    + '<div class="actions"><a class="button button--primary" href="' + escapeIdentityHtml(signIn) + '">Sign in</a></div>');
}

export function signInFailedPage(signIn: string, message: string, status: number): Response {
  return identityPage('Sign-in did not finish', '<p class="notice notice--error">' + escapeIdentityHtml(message) + '</p>'
    + '<div class="actions"><a class="button button--primary" href="' + escapeIdentityHtml(signIn) + '">Sign in again</a></div>', { status });
}
