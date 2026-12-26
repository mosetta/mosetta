/**
 * @doc useHttpResponse
 *
 * Returns the page's HTTP response control handle (`redirect(location, status?)` and
 * `setStatus(status)`) from the framework-agnostic `HTTP_RESPONSE_TOKEN` DI service.
 *
 * During server-side rendering (SSR), calling `redirect()` validates the target against the
 * project's redirect allowlist, immediately aborts pending `Suspense` work, and returns an empty
 * HTTP redirect with `Cache-Control: no-store`. Calling `setStatus()` sets the HTTP status code
 * (such as `404` or `403`) for the rendered HTML document.
 *
 * In the browser, `redirect()` transitions same-origin routes through the client router and
 * external allowlisted origins through `window.location.assign()`, while `setStatus()` is a no-op.
 *
 * @example Redirecting an unauthenticated visitor or returning HTTP 404
 * ```tsx
 * import { useHttpResponse } from '@mosetta/react';
 *
 * function ProtectedBlock({ signedIn, item }: { signedIn: boolean; item: unknown }) {
 *   const res = useHttpResponse();
 *   if (!signedIn) {
 *     res.redirect('/login', 302);
 *     return null;
 *   }
 *   if (!item) {
 *     res.setStatus(404);
 *     return <p>Not found</p>;
 *   }
 *   return <div>Loaded</div>;
 * }
 * ```
 */
import { HTTP_RESPONSE_TOKEN, NullHttpResponseControl } from '@mosetta/runtime/client';
import type { IHttpResponseControl, TRedirectStatus } from '@mosetta/runtime/client';
import { useDiOptional } from './di';

export type { IHttpResponseControl, TRedirectStatus };

const FALLBACK_CONTROL: IHttpResponseControl = new NullHttpResponseControl();

/** Returns the request/page HTTP response control handle (`redirect`, `setStatus`). */
export function useHttpResponse(): IHttpResponseControl {
  return useDiOptional(HTTP_RESPONSE_TOKEN) ?? FALLBACK_CONTROL;
}
