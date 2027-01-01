// Pure callback route authorization helpers mapping host doors and unified Capabilities API paths to service capabilities.
import { isValidPackageName } from '@mosetta/core/naming';
import { hostMediaPath } from '@mosetta/media/host';
import { ServiceProtocolCodec } from './protocol';
import type { IServiceActionAddress } from './protocolTypes';

export const CAPABILITIES_CALLBACK_PREFIX = '/__mosetta__/capabilities';

const SOURCE_OPS = new Set(['sources', 'check', 'draft', 'release', 'lock', 'released']);
const BUILT_OPS = new Set(['plan', 'push', 'draft', 'drafts']);

const SERVICE_SITE_CAPABILITIES: readonly string[] = [
  'content.read',
  'content.write',
  'media.read',
  'media.write',
  'previews.share',
  'code.read',
  'code.manage',
  'repositories.read',
  'database.read',
  'database.write',
  'actions.invoke',
];

const CONTENT_GATED_CAPABILITIES = new Set(['content.read', 'content.write', 'media.read', 'media.write']);

const PERSONAL_MEMORY_ACTIONS = new Set([
  'listConversations',
  'readConversation',
  'keepConversation',
  'removeConversation',
  'takeTask',
]);

const HOST_DOORS = new Map<string, { readonly capability: string; readonly methods: readonly string[] }>([
  ['/__mosetta__/preview/share', { capability: 'previews.share', methods: ['POST'] }],
  ['/__mosetta__/repositories', { capability: 'repositories.read', methods: ['GET'] }],
]);

function tailAfterPalette(pathname: string, kind: string, palette: string): string | null {
  for (const seg of [palette, encodeURIComponent(palette)]) {
    const prefix = `${kind}${seg}/`;
    if (pathname.startsWith(prefix)) return pathname.slice(prefix.length);
  }
  return null;
}

/** True when `action` targets a personal conversation/task memory action forbidden to cross-site services. */
export function isPersonalMemoryAction(action: IServiceActionAddress): boolean {
  return action.tile === 'memory' && PERSONAL_MEMORY_ACTIONS.has(action.action);
}

/** True when `pathname` targets the unified Capabilities HTTP API. */
export function isCapabilitiesCallbackPath(pathname: string): boolean {
  return pathname === CAPABILITIES_CALLBACK_PREFIX || pathname.startsWith(`${CAPABILITIES_CALLBACK_PREFIX}/`);
}

/** Maps a code API callback pathname + method to the required project RBAC operation (`code.edit` or `code.release`). */
export function codeCallbackOperation(pathname: string, palette: string, method: string): 'code.edit' | 'code.release' | null {
  const srcOp = tailAfterPalette(pathname, '/v1/palettes/', palette);
  if (srcOp && SOURCE_OPS.has(srcOp)) {
    const ok = srcOp === 'sources' ? (method === 'GET' || method === 'POST') : method === (srcOp === 'released' ? 'GET' : 'POST');
    return ok ? (srcOp === 'release' ? 'code.release' : 'code.edit') : null;
  }
  if (method !== 'POST') return null;
  const builtOp = tailAfterPalette(pathname, '/v1/code/palettes/', palette);
  if (builtOp && BUILT_OPS.has(builtOp)) return builtOp === 'plan' || builtOp === 'push' ? 'code.release' : 'code.edit';
  return pathname === `/v1/builds/palettes/${palette}` || pathname === `/v1/builds/palettes/${encodeURIComponent(palette)}` ? 'code.edit' : null;
}

function allGrantsHave(grants: readonly (readonly string[])[], capability: string): boolean {
  return grants.length > 0 && grants.every((set) => ServiceProtocolCodec.hasCapability(set, capability));
}

/** Computes the narrowed site capabilities intersection permitted for a service callback. */
export function effectiveServiceCapabilities(options: {
  readonly grants: readonly (readonly string[])[];
  readonly contentAllowed: boolean;
}): readonly string[] {
  if (!options.grants.length) return [];
  const allowed: string[] = [];
  for (const cap of SERVICE_SITE_CAPABILITIES) {
    if (!options.contentAllowed && CONTENT_GATED_CAPABILITIES.has(cap)) continue;
    if (allGrantsHave(options.grants, cap)) allowed.push(cap);
  }
  return allowed;
}

/** True when a capabilities database callback must execute strictly in read-only mode (no `database.write` grant). */
export function isDatabaseReadOnlyCallback(options: {
  readonly pathname: string;
  readonly grants: readonly (readonly string[])[];
}): boolean {
  const isDb = options.pathname === `${CAPABILITIES_CALLBACK_PREFIX}/database`
    || options.pathname.startsWith(`${CAPABILITIES_CALLBACK_PREFIX}/database/`);
  return isDb && !allGrantsHave(options.grants, 'database.write');
}

function parseDatabaseSubpath(subpath: string): { readonly palette: string; readonly op: 'query' | 'batch' | 'migrate' } | null {
  const slash = subpath.lastIndexOf('/');
  if (slash <= 0) return null;
  const rawPalette = subpath.slice(0, slash);
  const op = subpath.slice(slash + 1);
  if (op !== 'query' && op !== 'batch' && op !== 'migrate') return null;
  let palette: string;
  try {
    palette = decodeURIComponent(rawPalette);
  } catch {
    // safe: malformed URI encoding fails closed as unauthorized database route
    return null;
  }
  return isValidPackageName(palette) ? { palette, op } : null;
}

function authorizeDatabaseSubpath(subpath: string, method: string, grants: readonly (readonly string[])[]): boolean {
  if (!subpath) {
    return method === 'GET' && (allGrantsHave(grants, 'database.read') || allGrantsHave(grants, 'database.write'));
  }
  if (method !== 'POST') return false;
  const parsed = parseDatabaseSubpath(subpath);
  if (!parsed) return false;
  if (parsed.op === 'query') return allGrantsHave(grants, 'database.read') || allGrantsHave(grants, 'database.write');
  return allGrantsHave(grants, 'database.write');
}

function authorizeActionsSubpath(subpath: string, method: string, grants: readonly (readonly string[])[]): boolean {
  if (!allGrantsHave(grants, 'actions.invoke')) return false;
  if (!subpath) return method === 'GET';
  if (method !== 'POST') return false;
  const action = ServiceProtocolCodec.actionOfPath(`/api/server-action/${subpath}`);
  return Boolean(action && !isPersonalMemoryAction(action));
}

function authorizeContentOrMedia(options: {
  readonly resource: 'content' | 'media';
  readonly method: string;
  readonly grants: readonly (readonly string[])[];
  readonly contentAllowed: boolean;
}): boolean {
  if (!options.contentAllowed) return false;
  if (options.method === 'GET' || options.method === 'HEAD') {
    return allGrantsHave(options.grants, `${options.resource}.read`);
  }
  return options.method === 'POST' && allGrantsHave(options.grants, `${options.resource}.write`);
}

interface ICapabilitiesSubpathContext {
  readonly subpath: string;
  readonly method: string;
  readonly grants: readonly (readonly string[])[];
  readonly contentAllowed: boolean;
}

const CAPABILITIES_RESOURCE_AUTHORIZERS: Readonly<Record<string, (ctx: ICapabilitiesSubpathContext) => boolean>> = {
  database: (ctx) => authorizeDatabaseSubpath(ctx.subpath, ctx.method, ctx.grants),
  actions: (ctx) => authorizeActionsSubpath(ctx.subpath, ctx.method, ctx.grants),
  content: (ctx) => authorizeContentOrMedia({ resource: 'content', method: ctx.method, grants: ctx.grants, contentAllowed: ctx.contentAllowed }),
  media: (ctx) => authorizeContentOrMedia({ resource: 'media', method: ctx.method, grants: ctx.grants, contentAllowed: ctx.contentAllowed }),
  previews: (ctx) => ctx.subpath === 'share' && ctx.method === 'POST' && allGrantsHave(ctx.grants, 'previews.share'),
  code: (ctx) => Boolean(ctx.subpath) && (ctx.method === 'GET' || ctx.method === 'HEAD') && allGrantsHave(ctx.grants, 'code.read'),
  repositories: (ctx) => ctx.subpath === '' && ctx.method === 'GET' && allGrantsHave(ctx.grants, 'repositories.read'),
};

function authorizeCapabilitiesSubpath(options: {
  readonly pathname: string;
  readonly method: string;
  readonly grants: readonly (readonly string[])[];
  readonly contentAllowed: boolean;
}): boolean {
  const rest = options.pathname.slice(`${CAPABILITIES_CALLBACK_PREFIX}/`.length);
  const slash = rest.indexOf('/');
  const resource = slash === -1 ? rest : rest.slice(0, slash);
  const subpath = slash === -1 ? '' : rest.slice(slash + 1);
  const authorizer = Object.hasOwn(CAPABILITIES_RESOURCE_AUTHORIZERS, resource)
    ? CAPABILITIES_RESOURCE_AUTHORIZERS[resource]
    : undefined;
  return authorizer ? authorizer({ subpath, method: options.method, grants: options.grants, contentAllowed: options.contentAllowed }) : false;
}

/** Returns true when all grant sets allow the requested host door or unified Capabilities API callback. */
export function isDoorCallbackAuthorized(options: {
  readonly pathname: string;
  readonly method: string;
  readonly grants: readonly (readonly string[])[];
  readonly contentAllowed: boolean;
}): boolean {
  const { pathname, method, grants, contentAllowed } = options;
  if (pathname === CAPABILITIES_CALLBACK_PREFIX || pathname === `${CAPABILITIES_CALLBACK_PREFIX}/`) {
    return (method === 'GET' || method === 'HEAD')
      && effectiveServiceCapabilities({ grants, contentAllowed }).length > 0;
  }
  if (pathname.startsWith(`${CAPABILITIES_CALLBACK_PREFIX}/`)) {
    return authorizeCapabilitiesSubpath(options);
  }
  const isMediaRead = pathname.startsWith('/__mosetta__/media/resource/');
  const media = hostMediaPath(pathname) && contentAllowed
    ? { capability: isMediaRead ? 'media.read' : 'media.write', methods: isMediaRead ? ['GET', 'HEAD'] : ['POST'] }
    : undefined;
  const door = HOST_DOORS.get(pathname) ?? media;
  return Boolean(door && door.methods.includes(method) && allGrantsHave(grants, door.capability));
}
