// Pure callback route authorization helpers mapping host doors and unified Capabilities API paths to service capabilities.
import { hostMediaPath } from '@mosetta/media/host';
import { ServiceProtocolCodec } from './protocol';

const SOURCE_OPS = new Set(['sources', 'check', 'draft', 'release', 'lock', 'released']);
const BUILT_OPS = new Set(['plan', 'push', 'draft', 'drafts']);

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

function capabilityForCapabilitiesPath(pathname: string, method: string): string | null {
  if (!pathname.startsWith('/__mosetta__/capabilities/')) return null;
  const resource = pathname.slice('/__mosetta__/capabilities/'.length).split('/', 1)[0];
  const isRead = method === 'GET' || method === 'HEAD';
  if (resource === 'content') return isRead ? 'content.read' : 'content.write';
  if (resource === 'media') return isRead ? 'media.read' : 'media.write';
  if (resource === 'previews') return 'previews.share';
  if (resource === 'code') return isRead ? 'code.read' : 'code.manage';
  if (resource === 'repositories') return 'repositories.read';
  if (resource === 'database') return isRead ? 'database.read' : 'database.write';
  if (resource === 'actions') return 'actions.invoke';
  return null;
}

/** Returns true when all grant sets allow the requested host door or unified Capabilities API callback. */
export function isDoorCallbackAuthorized(options: {
  readonly pathname: string;
  readonly method: string;
  readonly grants: readonly (readonly string[])[];
  readonly contentAllowed: boolean;
}): boolean {
  const { pathname, method, grants, contentAllowed } = options;
  if (pathname === '/__mosetta__/capabilities' || pathname === '/__mosetta__/capabilities/') {
    return method === 'GET' || method === 'HEAD';
  }
  const unified = capabilityForCapabilitiesPath(pathname, method);
  if (unified) {
    return grants.every((set) => ServiceProtocolCodec.hasCapability(set, unified)
      || (unified === 'database.write' && ServiceProtocolCodec.hasCapability(set, 'database.read')));
  }
  const isMediaRead = pathname.startsWith('/__mosetta__/media/resource/');
  const media = hostMediaPath(pathname) && contentAllowed
    ? { capability: isMediaRead ? 'media.read' : 'media.write', methods: isMediaRead ? ['GET', 'HEAD'] : ['POST'] }
    : undefined;
  const door = HOST_DOORS.get(pathname) ?? media;
  return Boolean(door && door.methods.includes(method) && grants.every((set) => ServiceProtocolCodec.hasCapability(set, door.capability)));
}
