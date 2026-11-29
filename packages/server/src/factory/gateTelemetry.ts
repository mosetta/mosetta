import { DEGRADED_HEADER } from '@mosetta/router/core';
import { BLOCK_HEADER, HostContextCodec, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';
import { siteIconTagOf } from '@mosetta/content/siteIcon';
import type { ISiteIconPointer } from '@mosetta/content/siteIcon';
import type { StoreConnectors } from '@mosetta/stores';
import type { IClientTelemetryConfig, RequestTrace } from '@mosetta/telemetry';
import { safeScriptJson } from '../internal/httpHelpers';
import { iconAddressOf, SITE_ICON_HEADER } from '../seo';
import { ACTION_ROUTE_PREFIX } from '../siteComposition';
import { BLOCK_WORD_MAX, MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER, text } from './shared';
import type { SiteKnowledge } from './siteKnowledge';

export interface IFactoryTelemetry {
  readonly trace: RequestTrace;
  readonly clientConfigFor?: (matched: { readonly route: string; readonly pageId: string }) => Promise<IClientTelemetryConfig | null>;
}

/** Appends the client telemetry configuration `<script>` tag to a streamed HTML response. */
export function appendTelemetryScript(response: Response, config: IClientTelemetryConfig): Response {
  const tag = `\n<script id="mosettaTelemetry" type="application/json">${safeScriptJson(config)}</script>`;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  if (!response.body) {
    return new Response(tag, { status: response.status, statusText: response.statusText, headers });
  }
  const tail = new TextEncoder().encode(tag);
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.enqueue(tail);
        controller.close();
        return;
      }
      if (value) controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}

function recordMatchedRoute(telemetry: IFactoryTelemetry, rawAnswer: Response): { readonly matchedRoute: string; readonly matchedPage: string } {
  const matchedRoute = rawAnswer.headers.get(MATCHED_ROUTE_HEADER) ?? '';
  const matchedPage = rawAnswer.headers.get(MATCHED_PAGE_HEADER) ?? '';
  if (matchedRoute || matchedPage) {
    telemetry.trace.enrich({
      ...(matchedRoute ? { route: matchedRoute } : {}),
      ...(matchedPage ? { pageId: matchedPage } : {}),
    });
    telemetry.trace.step('route.matched', 'route', { statusCode: rawAnswer.status });
  }
  return { matchedRoute, matchedPage };
}

function traceLevelFor(status: number, degraded = false): 'error' | 'warn' | 'info' {
  if (degraded) return 'warn';
  if (status >= 500) return 'error';
  return status >= 400 ? 'warn' : 'info';
}

/** Records trace steps and optionally injects client telemetry config into a 200 HTML response. */
export async function applyGateTelemetry(request: Request, rawAnswer: Response, telemetry: IFactoryTelemetry | undefined): Promise<Response> {
  if (!telemetry) return rawAnswer;
  const { matchedRoute, matchedPage } = recordMatchedRoute(telemetry, rawAnswer);
  const pathname = new URL(request.url).pathname;
  if (pathname.startsWith(ACTION_ROUTE_PREFIX)) {
    telemetry.trace.step('action.call', 'action', {
      statusCode: rawAnswer.status,
      level: traceLevelFor(rawAnswer.status),
      attrs: { actionPath: pathname },
    });
    return rawAnswer;
  }
  if (!rawAnswer.headers.get('content-type')?.includes('text/html')) return rawAnswer;
  const degraded = rawAnswer.headers.has(DEGRADED_HEADER);
  telemetry.trace.step(degraded ? 'ssr.degraded' : 'ssr.render', 'ssr', {
    statusCode: rawAnswer.status,
    level: traceLevelFor(rawAnswer.status, degraded),
  });
  if (rawAnswer.status !== 200 || !telemetry.clientConfigFor) return rawAnswer;
  const clientConfig = await telemetry.clientConfigFor({ route: matchedRoute, pageId: matchedPage }).catch(() => null);
  return clientConfig ? appendTelemetryScript(rawAnswer, clientConfig) : rawAnswer;
}

/** Answers `/favicon.ico` from the site's own icon, the host's default icon header, or 404. */
export async function serveFavicon(
  request: Request,
  ctx: { readonly knowledge: SiteKnowledge; readonly manager: StoreConnectors; readonly selector: string; readonly own: ISiteIconPointer | null },
): Promise<Response> {
  if (ctx.own) {
    const picture = await ctx.knowledge.siteIconPictureFor(ctx.manager, ctx.selector, ctx.own.tag);
    if (picture) {
      const named = siteIconTagOf(new URL(request.url)) === ctx.own.tag;
      return new Response(request.method === 'HEAD' ? null : picture.body as BodyInit, {
        headers: {
          'content-type': picture.type,
          'cache-control': named ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
          'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
          'x-content-type-options': 'nosniff',
        },
      });
    }
  }
  const fallback = iconAddressOf(request.headers.get(SITE_ICON_HEADER));
  if (fallback?.startsWith('data:image/svg+xml,')) {
    return new Response(request.method === 'HEAD' ? null : decodeURIComponent(fallback.slice('data:image/svg+xml,'.length)), {
      headers: {
        'content-type': 'image/svg+xml',
        'cache-control': 'public, max-age=86400',
        'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
      },
    });
  }
  if (fallback?.startsWith('https://')) {
    return new Response(null, { status: 302, headers: { location: fallback, 'cache-control': 'public, max-age=3600' } });
  }
  return text(404, 'no icon here');
}

/** Hands a service's calling block back to the host for cross-site forwarding. */
export function serviceHandOver(block: IBlock | null): Response {
  const headers = new Headers({ [SERVICE_CALL_HEADER]: '1', 'cache-control': 'no-store' });
  const word = block ? HostContextCodec.encodeBlock(block) : null;
  if (word && word.length <= BLOCK_WORD_MAX) headers.set(BLOCK_HEADER, word);
  else if (word) console.warn(`[mosetta factory gate] the calling block's settings are too large to hand over (${word.length} bytes) — the service is told of no block`);
  return new Response(null, { status: 204, headers });
}
