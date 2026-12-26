// Framework-agnostic HTTP response control service (HTTP_RESPONSE_TOKEN):
// - During SSR: delegates to the per-request SSR render channel (first-write-wins redirect + early abort, status code).
// - In the browser (SPA): validates location via RedirectPolicy and navigates via ClientRouter (same-origin pages)
//   or window.location.assign (host doors / allowed external origins); setStatus is a no-op.
// - In editor preview specimens: no-op so previews never hijack the Workbench window.
import { SingleDiToken } from '@mosetta/di';
import { RedirectPolicy } from '@mosetta/core/internal';
import type { IRedirectPolicyContext, TRedirectStatus } from '@mosetta/core/internal';
import type { ISsrRenderChannel } from './headWriter';
import type { IRouter } from './routerContract';

export type { TRedirectStatus };

/** Framework-agnostic control handle for HTTP redirects and response status codes. */
export interface IHttpResponseControl {
  /**
   * Redirects the visitor to `location` (default status `302`).
   * In SSR this aborts pending rendering immediately and returns an empty redirect response;
   * in the browser it transitions via the client router or `window.location.assign`.
   * Unsafe or disallowed external origins are rejected fail-closed.
   */
  redirect(location: string, status?: TRedirectStatus): void;
  /**
   * Sets the HTTP response status code for the current SSR document (e.g. `404`, `403`, `410`).
   * No-op in the browser.
   */
  setStatus(status: number): void;
}

/** DI token providing the request/page HTTP response control handle. */
export const HTTP_RESPONSE_TOKEN = new SingleDiToken<IHttpResponseControl>('@mosetta/runtime/http-response');

/** No-op implementation used inside preview specimens and channel-less environments. */
export class NullHttpResponseControl implements IHttpResponseControl {
  redirect(): void {
    // deliberate: preview specimens never navigate the host window
  }

  setStatus(): void {
    // deliberate: no HTTP response status in preview or browser-less context
  }
}

/** Server-side implementation forwarding redirects and status updates to `ISsrRenderChannel`. */
export class SsrHttpResponseControl implements IHttpResponseControl {
  constructor(private readonly channel: ISsrRenderChannel) {}

  redirect(location: string, status?: TRedirectStatus): void {
    this.channel.redirect?.(location, status);
  }

  setStatus(status: number): void {
    this.channel.setStatus?.(status);
  }
}

export interface IBrowserHttpResponsePolicy {
  readonly canonicalOrigin?: string | null;
  readonly authOrigin?: string | null;
  readonly allowedOrigins?: readonly string[];
}

export interface IBrowserLocationHost {
  readonly origin: string;
  assign(url: string): void;
}

function browserLocationHost(): IBrowserLocationHost | null {
  if (typeof window === 'undefined' || !window.location) return null;
  return {
    origin: window.location.origin,
    assign: (url) => window.location.assign(url),
  };
}

function isHostDoorPath(location: string, origin: string): boolean {
  try {
    const parsed = new URL(location, origin);
    return parsed.pathname.startsWith('/__mosetta__/') || parsed.pathname.startsWith('/api/');
  } catch {
    // safe: unparseable path falls back to full navigation
    return true;
  }
}

/** Browser-side implementation validating redirect targets and routing via `IRouter` or `location.assign`. */
export class BrowserHttpResponseControl implements IHttpResponseControl {
  private readonly host: IBrowserLocationHost | null;

  constructor(
    private readonly router: IRouter | null,
    private readonly policy: IBrowserHttpResponsePolicy = {},
    host?: IBrowserLocationHost | null,
  ) {
    this.host = host === undefined ? browserLocationHost() : host;
  }

  redirect(location: string, _status?: TRedirectStatus): void {
    if (!this.host) return;
    const ctx: IRedirectPolicyContext = {
      requestOrigin: this.host.origin,
      canonicalOrigin: this.policy.canonicalOrigin,
      authOrigin: this.policy.authOrigin,
      allowedOrigins: this.policy.allowedOrigins,
      allowLocalhost: RedirectPolicy.isLocalhostOrigin(this.host.origin),
    };
    const decision = RedirectPolicy.evaluate(location, ctx);
    if (!decision.allowed) {
      console.warn(`[mosetta] blocked browser redirect (${decision.reason}): ${String(location)}`);
      return;
    }
    if (decision.sameOrigin && this.router?.active && !isHostDoorPath(decision.location, this.host.origin)) {
      const host = this.host;
      void this.router.navigate(decision.location, { replace: true }).then((moved) => {
        if (!moved) host.assign(decision.location);
      }, () => {
        // fallback: router navigation failure falls back to standard browser assignment
        host.assign(decision.location);
      });
      return;
    }
    this.host.assign(decision.location);
  }

  setStatus(): void {
    // deliberate: HTTP status codes apply to SSR responses only
  }
}
