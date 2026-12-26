// Binds the unified Capabilities HTTP API (`/ __mosetta__/capabilities/*`) into a project host.
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { IHostSession } from '../host/hostIdentity';
import { sharePreview } from '../host/hostPreviewDoors';
import { mayHere, ownsHere } from '../host/people';
import type { IProjectConfig } from '../platform/project';
import { handleRepositories } from '../platform/resources';
import { personOf } from '../tokens/tokens';
import { handleCapabilitiesHttp } from './capabilitiesHttp';
import type { ICapabilitiesPort } from './capabilitiesHttp';
import {
  CAPABILITIES_API_PREFIX,
  capabilityDeniedResponse,
  parseRequestedCapabilitiesHeader,
  resolveEffectiveCapabilities,
} from './capabilitiesModel';

function rewriteRequestPath(request: Request, nextPath: string): Request {
  const url = new URL(request.url);
  url.pathname = nextPath;
  return new Request(url.toString(), request);
}

async function isActionReadOnly(
  request: Request,
  subpath: string,
  again: (inner: Request) => Promise<Response>,
): Promise<boolean> {
  const slash = subpath.lastIndexOf('/');
  if (slash <= 0) return false;
  const moduleId = subpath.slice(0, slash);
  const actionName = subpath.slice(slash + 1);
  const listReq = new Request(new URL('/api/server-action/', request.url), {
    method: 'GET',
    headers: request.headers,
  });
  const listed = await again(listReq);
  if (!listed.ok) return false;
  const body = await listed.json().catch(() => null) as {
    readonly modules?: readonly {
      readonly module?: string;
      readonly actions?: readonly { readonly name?: string; readonly readOnly?: boolean; readonly mcp?: { readonly readOnly?: boolean } }[];
    }[];
  } | null;
  const mod = body?.modules?.find((m) => m.module === moduleId);
  const action = mod?.actions?.find((a) => a.name === actionName);
  return Boolean(action && (action.readOnly === true || action.mcp?.readOnly === true));
}

function bindCapabilitiesPort(
  base: ICapabilitiesPort,
  options: {
    readonly config: IProjectConfig;
    readonly session: IHostSession;
    readonly again: (inner: Request) => Promise<Response>;
  },
): ICapabilitiesPort {
  const { config, session, again } = options;
  return {
    ...base,
    writeContent(request, subpath) {
      if (subpath === 'memory' && config.projectMemoryCommands) {
        return config.projectMemoryCommands(rewriteRequestPath(request, PROJECT_MEMORY_PATH));
      }
      if (config.contentCommands) {
        return config.contentCommands(rewriteRequestPath(request, CONTENT_COMMAND_PATH));
      }
      return Promise.resolve(Response.json({ error: { code: 'CONTENT_AUTHORITY_UNAVAILABLE' } }, { status: 501 }));
    },
    handleMedia(request, subpath) {
      if (!config.mediaFetch) {
        return Promise.resolve(Response.json({ error: { code: 'MEDIA_AUTHORITY_UNAVAILABLE' } }, { status: 503 }));
      }
      return config.mediaFetch(rewriteRequestPath(request, `/__mosetta__/media/${subpath}`));
    },
    sharePreview(request) {
      return sharePreview(request, config, { session, keepAlive: (work) => work });
    },
    handleRepositories(request) {
      return handleRepositories(request, personOf(session), config.repositories);
    },
    async handleAction(request, subpath, { readOnly }) {
      if (!subpath) {
        return again(rewriteRequestPath(request, '/api/server-action/'));
      }
      if (readOnly && request.method === 'POST') {
        const safe = await isActionReadOnly(request, subpath, again);
        if (!safe) {
          return capabilityDeniedResponse('actions.invoke', {
            code: 'READ_ONLY_MODE',
            message: 'Mutating action blocked in read-only mode. Pass --remote-write to allow mutating remote actions.',
          });
        }
      }
      return again(rewriteRequestPath(request, `/api/server-action/${subpath}`));
    },
    ...(config.identity?.delegate ? { delegate: (selection) => config.identity!.delegate!(selection) } : {}),
  };
}

/** True when `pathname` targets the unified Capabilities HTTP API. */
export function isCapabilitiesApiPath(pathname: string): boolean {
  return pathname === CAPABILITIES_API_PREFIX || pathname.startsWith(`${CAPABILITIES_API_PREFIX}/`);
}

/** Serves `/__mosetta__/capabilities/*` with `token.scope ∩ RBAC(person)` enforcement. */
export async function serveProjectCapabilities(options: {
  readonly request: Request;
  readonly config: IProjectConfig;
  readonly session: IHostSession;
  readonly again: (inner: Request) => Promise<Response>;
}): Promise<Response> {
  const { request, config, session, again } = options;
  const caller = await config.identity?.caller() ?? null;
  const tokenScopes = parseRequestedCapabilitiesHeader(request.headers.get('x-mosetta-capabilities'));
  const viaReadOnly = caller?.proof.via?.some((v) => v === 'capabilities:read-only' || v.endsWith(':read-only')) ?? false;
  const readOnly = request.headers.get('x-mosetta-capabilities-mode') === 'read-only' || viaReadOnly;
  const effective = resolveEffectiveCapabilities({
    projectId: config.projectId ?? 'site',
    scopeIds: config.scopeIds ?? ['common'],
    may: config.people.get(session.sub) ?? [],
    tokenScopes,
    readOnly,
  });
  const basePort = config.capabilitiesApi;
  const boundPort = basePort ? bindCapabilitiesPort(basePort, { config, session, again }) : null;
  return handleCapabilitiesHttp(request, boundPort, {
    capabilities: effective,
    readOnly,
    owner: ownsHere(config, session.sub),
    canManageSecrets: mayHere(config, session.sub, 'secrets.manage'),
  });
}
