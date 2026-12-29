import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { PROJECT_INFO_PATH } from '@mosetta/content/host';
import type { THostCapabilities } from '@mosetta/content/host';
import { handleTranslate, TRANSLATE_PATH } from '@mosetta/content/i18n-host';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import { MEDIA_LIST_PATH, MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { PREVIEW_OPEN_PATH } from '@mosetta/content/preview';
import { siteIconAddress } from '@mosetta/content/siteIcon';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { TRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { acceptBeacon, BEACON_MAX_BYTES } from '@mosetta/telemetry-core/beacon';
import { TELEMETRY_BEACON_PATH } from './hostTelemetry';
import { StoreConnectors } from '@mosetta/stores';
import { callerOf, isEditingSurface, PREVIEW_SHARE_PATH } from './gateKeeper';
import { HOST_PROJECT, INSTALLATIONS_PATH, SERVICES_PATH } from './hostConfigTypes';
import type { IHostConfig } from './hostConfigTypes';
import { handleHostDatabase, isDatabasePath } from './hostDatabase';
import { boundedBody, editorsOnly, jsonError } from './hostHeaders';
import { openPreview, sharePreview } from './hostPreviewDoors';
import type { TKeepAlive } from './hostPreviewDoors';
import { handleHostSecrets, SECRETS_PATH } from './hostSecrets';
import { handleMediaDescribe, MEDIA_DESCRIBE_PATH } from './mediaDescribeHttp';
import { handleSettingsMigrationRequest, SETTINGS_MIGRATE_PATH } from '../authorities/content/migrationIsolateRunner';
import { isMember, mayHere, mayOf, ownsHere } from './people';
import { PREVIEW_DRAFTS_PATH, serveDrafts } from './previewOverride';

export const PROJECT_PATH = PROJECT_INFO_PATH;

/**
 * What a host adds to the host — the platform (project.ts): its own routes, before the gate, the
 * capabilities they keep for the editor, what they add to the project's description, and which of
 * its paths answer by who edits. `again` serves a request anew, the extension included.
 */
export interface IHostExtension<C extends IHostConfig> {
  capabilities(config: C): THostCapabilities;
  describe(config: C, owner?: boolean): Readonly<Record<string, unknown>>;
  needsEditors(pathname: string): boolean;
  serve(request: Request, config: C, ctx: IHostContext | undefined, again: (request: Request) => Promise<Response>): Promise<Response | null>;
}

/**
 * What the host itself keeps for the editor beyond the protocol's routes, by name → the path where
 * it answers: only what it can serve here — no root key, no secrets.
 */
export function hostCapabilitiesOf(config: IHostConfig): THostCapabilities {
  const declared: Partial<Record<keyof THostCapabilities, string>> = {};
  if (config.mediaFetch) declared.media = MEDIA_UPLOAD_PATH;
  if (config.secrets) declared.secrets = SECRETS_PATH;
  if (config.serviceCall) declared.services = SERVICES_PATH;
  return declared;
}

/** the host's paths whose answer depends on who may edit */
export function hostNeedsEditors(pathname: string): boolean {
  return pathname === CONTENT_COMMAND_PATH || pathname === SETTINGS_MIGRATE_PATH || pathname === PROJECT_PATH || pathname === TRANSLATE_PATH || pathname === MEDIA_UPLOAD_PATH || pathname === MEDIA_LIST_PATH || pathname === MEDIA_DESCRIBE_PATH || pathname === PREVIEW_SHARE_PATH
    || pathname === PREVIEW_OPEN_PATH || pathname === SECRETS_PATH || pathname === SERVICES_PATH || isDatabasePath(pathname);
}

export async function readManifestSummary(config: IHostConfig): Promise<{ runtimePages?: string[]; pages: { pattern: string; name: string; rev: number }[]; icon: string | null }> {
  try {
    const content = new StoreConnectors(config.providers, config.manifestFetch).pick('content', 'get');
    if (!content) return { pages: [], icon: null };
    const response = await content.get(MANIFEST_PATH);
    if (!response.ok) {
      await response.body?.cancel();
      return { pages: [], icon: null };
    }
    const manifest = parseSiteManifest(await response.json());
    if (!manifest) return { pages: [], icon: null };
    return {
      runtimePages: manifest.routes.filter((route) => !route.endpoint && Object.hasOwn(manifest.roots.pages, route.name)).map((route) => route.name),
      pages: manifest.routes.map(({ pattern, name, rev }) => ({ pattern, name, rev })),
      icon: manifest.icon ? siteIconAddress(manifest.icon.tag) : null,
    };
  } catch {
    // fallback: unreachable content store leaves pages/icon empty in self-description
    return { pages: [], icon: null };
  }
}

async function describeProject<C extends IHostConfig>(request: Request, config: C, extension: IHostExtension<C> | null): Promise<Response> {
  const url = new URL(request.url);
  const [session, summary] = await Promise.all([callerOf(request, config), readManifestSummary(config)]);
  const capabilities = { ...hostCapabilitiesOf(config), ...extension?.capabilities(config) };
  return new Response(JSON.stringify({
    host: url.host,
    publicOrigin: config.publicOrigin,
    workbench: config.editPages?.[0] ?? null,
    pages: summary.pages,
    signedIn: session ? { id: session.sub, via: session.via, login: session.login } : null,
    editor: session ? isMember(config, session.sub) : false,
    may: session ? mayOf(config, session.sub) : [],
    authOrigin: config.identity ? url.origin + '/__mosetta__/identity' : null,
    accountUrl: config.accountUrl ?? null,
    disabledDistributions: config.disabledDistributions ?? [],
    capabilities,
    icon: summary.icon,
    ...extension?.describe(config, Boolean(session && ownsHere(config, session.sub))),
  }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

export function tryCommandDoor(
  pathname: string,
  request: Request,
  options: { readonly config: IHostConfig; readonly keepAlive: TKeepAlive },
): Promise<Response> | null {
  const { config, keepAlive } = options;
  if (pathname === TELEMETRY_BEACON_PATH) {
    return keepAlive(boundedBody(request, BEACON_MAX_BYTES).then((body) => acceptBeacon(request, body, {
      projectId: config.projectId ?? HOST_PROJECT, ...config.telemetry,
    })));
  }
  if (pathname === PROJECT_MEMORY_PATH) {
    return Promise.resolve(config.projectMemoryCommands ? keepAlive(config.projectMemoryCommands(request)) : jsonError(501, 'PROJECT_MEMORY_AUTHORITY_UNAVAILABLE'));
  }
  if (pathname === SITE_ICON_COMMAND_PATH) {
    return Promise.resolve(config.siteIcon ? keepAlive(config.siteIcon(request)) : jsonError(503, 'ICON_AUTHORITY_UNAVAILABLE'));
  }
  if (pathname === CONTENT_COMMAND_PATH) {
    return Promise.resolve(config.contentCommands ? keepAlive(config.contentCommands(request)) : jsonError(501, 'CONTENT_AUTHORITY_UNAVAILABLE'));
  }
  return null;
}

function resolveAppDatabaseRpc(config: IHostConfig, ctx: IHostContext | undefined): IDatabaseRpc | null {
  if (!config.projectId || !config.databaseGrant) return null;
  const grant = config.databaseGrant(config.projectId, ctx);
  if (!grant) return null;
  const candidate = grant() as Partial<IDatabaseRpc> | null | undefined;
  return candidate && typeof candidate.query === 'function' && typeof candidate.batch === 'function'
    ? (candidate as IDatabaseRpc)
    : null;
}

export function tryHostEditorDoor<C extends IHostConfig>(
  pathname: string,
  request: Request,
  options: { readonly config: C; readonly extension: IHostExtension<C> | null; readonly ctx?: IHostContext; readonly keepAlive: TKeepAlive },
): Promise<Response> | null {
  const { config, extension, ctx, keepAlive } = options;
  if (pathname === PROJECT_PATH && request.method === 'GET') return describeProject(request, config, extension);
  if (isDatabasePath(pathname)) {
    return editorsOnly(request, config, (session) => handleHostDatabase(request, {
      rpc: resolveAppDatabaseRpc(config, ctx),
      owner: ownsHere(config, session.sub),
    }));
  }
  if (pathname === TRANSLATE_PATH) return editorsOnly(request, config, () => handleTranslate(request, config.translator));
  if (pathname === MEDIA_DESCRIBE_PATH) {
    return editorsOnly(request, config, (session) => handleMediaDescribe(request, {
      secrets: config.secrets,
      projectId: config.projectId,
      canEdit: mayHere(config, session.sub, 'content.edit', 'common'),
      describer: config.mediaDescriber,
      fetchImpl: config.siteFetch,
    }));
  }
  if (pathname === SETTINGS_MIGRATE_PATH) {
    return editorsOnly(request, config, (session) => {
      if (!mayHere(config, session.sub, 'content.edit', 'common')) return Promise.resolve(jsonError(403, 'FORBIDDEN'));
      return handleSettingsMigrationRequest(request, config.loader);
    });
  }
  if (pathname === PREVIEW_SHARE_PATH) return editorsOnly(request, config, (session) => sharePreview(request, config, { session, keepAlive }));
  if (pathname === PREVIEW_OPEN_PATH) return openPreview(request, config, { keepAlive });
  if (pathname === PREVIEW_DRAFTS_PATH) return serveDrafts(request, config.providers, config.sessionSecret, undefined, config.projectId ?? new URL(request.url).hostname);
  if (pathname === SERVICES_PATH || pathname === INSTALLATIONS_PATH || pathname.startsWith(INSTALLATIONS_PATH + '/')) {
    return Promise.resolve(jsonError(501, 'SERVICE_PORT_UNAVAILABLE'));
  }
  if (pathname === SECRETS_PATH) {
    return editorsOnly(request, config, (session) => handleHostSecrets(request, session, config.secrets, config.projectId, mayHere(config, session.sub, 'secrets.manage')));
  }
  return null;
}

export async function bootstrapDefaultServices(
  request: Request,
  config: IHostConfig,
  run: (inward: Request, executionOverride?: TRequestExecution) => Promise<Response>,
): Promise<void> {
  if (request.method !== 'GET' || !isEditingSurface(new URL(request.url), config) || !config.serviceCall || !config.defaultServices?.length) {
    return;
  }
  try {
    const defaultsRes = await config.serviceCall(
      new Request(new URL(SERVICES_PATH, request.url), { method: 'GET', headers: request.headers }),
      run,
      { defaultsBootstrap: true },
    );
    await defaultsRes?.body?.cancel();
  } catch {
    // safe: best-effort bootstrap; workbench HTML still renders if a default service publisher is unavailable
  }
}
