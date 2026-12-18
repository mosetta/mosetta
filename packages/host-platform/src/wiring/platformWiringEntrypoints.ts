import { fetchPaletteService } from '../host/paletteService';
import { IdentityError } from '@mosetta/identity';
import { withBoundedBrowserCaching } from '@mosetta/server/browserCaching';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { PlatformInternalHttp } from '../authorities/platformInternalHttp';
import { previewFetch } from '../authorities/previewAuthority';
import type { IRootPreviewReadConfig } from '../authorities/previewAuthority';
import { resourceReadFetch } from '../authorities/resourceReadRuntime';
import type { IRootResourceRuntimeConfig } from '../authorities/resourceRuntime';
import type { IProjectAuthorizationBinding } from '../authorization/projectAuthorization';
import type { IPreviewInvocationProps, IResourceReadInvocationProps } from '../bridges/internalProps';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { closedTo } from '../host/addressGate';
import { callerOutboundRequest } from '../host/callerOutbound';
import type { ICallerOutboundProps } from '../host/callerOutbound';
import { opensSharedView } from '../host/gateKeeper';
import { identityFailureResponse } from '../internal/internalAuth';
import { RegistrySchemaNotReady } from '../platform/registryDatabase';
import { apiOriginOf, withApiInternalSecret } from './hostWiring';
import { assertContentSourceForCallback } from './hostWiringAuthorities';
import type { IPortablePlatformConfig } from './platformWiringConfig';
import type { IProjectPurgeConfig } from '../gc/projectPurge';
import { handlePlatformInternalRoutes } from './platformWiringInternal';
import { isPlatformSite } from './platformWiringServe';

/** Portable top-level platform fetch handler (internal routes -> IP allow-list / shared preview -> servePlatformProject). */
export async function servePlatformRequest(
  request: Request,
  options: IProjectPurgeConfig & {
    readonly internalSecret: string | undefined;
    readonly allowedIps: string | undefined;
    readonly previewKey: string | undefined;
    readonly clientIp?: (request: Request) => string | undefined;
    readonly projectAuthorizationSource: () => IProjectAuthorizationBinding;
    readonly previewReadConfig: () => IRootPreviewReadConfig;
    readonly contentFetch: () => typeof fetch;
    readonly internalHttp: () => PlatformInternalHttp;
    readonly internalDatabase?: (projectId: string) => IDatabaseRpc | null;
    readonly internalMigrations?: Parameters<IDatabaseRpc['migrate']>[0];
    readonly serveProject: (request: Request, admitPreview?: (projectId: string) => Promise<boolean>) => Promise<Response>;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const handled = await handlePlatformInternalRoutes(request, options);
  if (handled) return handled;
  const closed = closedTo(request, options.allowedIps, options.clientIp);
  if (closed && !(await opensSharedView(request, options.previewKey))) return closed;
  const fail = options.onError ?? identityFailureResponse;
  try {
    const admitPreview = closed ? (projectId: string) => opensSharedView(request, options.previewKey, undefined, undefined, projectId) : undefined;
    return withBoundedBrowserCaching(await options.serveProject(request, admitPreview));
  } catch (error) {
    // safe: top-level platform fetch boundary converts errors into sanitized HTTP failure responses
    return fail(error);
  }
}

/** Portable platform CallerOutbound handler (API routing, platform site check, content source guard). */
export async function handlePlatformCallerOutbound(
  request: Request,
  props: ICallerOutboundProps,
  options: {
    readonly platform: () => IPortablePlatformConfig;
    readonly internalSecret: string | undefined;
    readonly scheme?: 'http' | 'https';
    readonly clientIpHeader?: string;
    readonly serveInner: (forwarded: Request, contentSource?: IRootSourceAdmission) => Promise<Response>;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const fail = options.onError ?? identityFailureResponse;
  try {
    const forwarded = callerOutboundRequest(request, props, Date.now(), options.clientIpHeader);
    if (forwarded instanceof Response) return forwarded;
    const platform = options.platform();
    if (props.binding) return await fetchPaletteService(forwarded, props.binding, platform.paletteService);
    const api = apiOriginOf(platform, options.scheme ?? 'https');
    if (api && platform.api && new URL(forwarded.url).origin === api) {
      return await platform.api.fetch(withApiInternalSecret(forwarded, options.internalSecret));
    }
    if (!await isPlatformSite(platform, new URL(forwarded.url).hostname, platform.projectsDomain)) {
      if (props.localOnly) return new Response(null, { status: 403 });
      return await fetch(forwarded);
    }
    assertContentSourceForCallback(new URL(forwarded.url).pathname, props.content);
    return await options.serveInner(forwarded, props.content);
  } catch (error) {
    // safe: platform outbound entrypoint translates errors into sanitized HTTP responses
    return fail(error);
  }
}

function classifyReadInvocationPhase(error: unknown): string {
  const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
  if (stack.includes('PublicAccessKeysCache')) return 'PUBLIC_KEYS';
  if (stack.includes('FixedCredentialStoreReadAuthority.checkpoint')) return 'READ_WINDOW';
  if (stack.includes('SqlIdentitySessions')) return 'IDENTITY_SQL';
  if (stack.includes('SqlProjectResourceCatalogues')) return 'PROJECT_CATALOGUE';
  if (stack.includes('CurrentProjectAccess')) return 'CURRENT_ACCESS';
  if (stack.includes('FixedCredentialStoreReadAuthority')) return 'READ_AUTHORITY';
  return error instanceof RegistrySchemaNotReady ? 'PRIMARY_SCHEMA' : 'UNKNOWN';
}

/** Portable ResourceReadInvocation handler with safe label-only rejection telemetry. */
export async function handlePlatformResourceReadInvocation(
  request: Request,
  props: IResourceReadInvocationProps,
  options: {
    readonly resourceReadConfig: () => IRootResourceRuntimeConfig;
    readonly contentFetch: () => typeof fetch;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const started = Date.now();
  const fail = options.onError ?? identityFailureResponse;
  try {
    return await resourceReadFetch(options.resourceReadConfig(), props, request, options.contentFetch());
  } catch (error) {
    // safe: resource read entrypoint logs sanitized label-only telemetry and converts errors to HTTP replies
    console.warn('[mosetta] Resource read rejected', {
      phase: classifyReadInvocationPhase(error),
      code: error instanceof IdentityError ? error.code : 'UNEXPECTED',
      elapsedMs: Date.now() - started,
    });
    return fail(error);
  }
}

/** Portable PreviewRead handler mapping FORBIDDEN to 404. */
export async function handlePlatformPreviewRead(
  request: Request,
  props: IPreviewInvocationProps,
  options: {
    readonly previewReadConfig: () => IRootPreviewReadConfig;
    readonly contentFetch: () => typeof fetch;
    readonly onError?: (error: unknown) => Response;
  },
): Promise<Response> {
  const fail = options.onError ?? identityFailureResponse;
  try {
    return await previewFetch(options.previewReadConfig(), props, request, options.contentFetch());
  } catch (error) {
    // safe: preview read entrypoint maps FORBIDDEN to 404 and other errors via sanitized failure reply
    return error instanceof IdentityError && error.code === 'FORBIDDEN' ? new Response(null, { status: 404 }) : fail(error);
  }
}
