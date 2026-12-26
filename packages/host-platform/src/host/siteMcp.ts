import { parseTileId } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { JoinedMcpServer, McpRpcDispatcher, signInFirst, SiteActionToolsServer } from '@mosetta/server-action/mcp';
import type { IMcpServer } from '@mosetta/server-action/mcp';
import { crossOrigin } from './gateKeeper';
import { HOST_PROJECT } from './hostConfigTypes';
import type { IHostConfig } from './hostConfigTypes';
import { boundedBody } from './hostHeaders';
import { isMcpActionDisabled, mcpPaletteSourceOf } from './mcpPolicy';
import { paletteMcpListing } from './paletteMcp';

export const SITE_MCP_PATH = '/mcp';
const OAUTH_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
const MCP_MAX_BODY_BYTES = 16 * 1024 * 1024;

const CONTENT_TOOL_NAMES = new Set([
  'list_scopes', 'list_pages', 'read_page', 'read_node', 'list_blocks', 'describe_block',
  'create_draft', 'edit_draft', 'save_draft', 'create_page', 'create_prefab',
  'publish_page', 'discard_draft', 'share_preview', 'media_upload_url', 'upload_media_from_url',
]);

const BUILTIN_CONTENT_RULES = [
  'This site is built of blocks. Never modify a live page directly: open a draft (create_draft or create_page), edit with edit_draft or save_draft, and publish_page only when requested.',
  'Read a page with read_page (outline) and inspect a single block with read_node; inspect block settings with describe_block (list_blocks lists available blocks).',
  'Use read_notes / edit_notes for site memory and read_journal / list_resources for project context.',
].join('\n\n');

const SERVER_ACTION_CALL_RE = /^\/api\/server-action\/(.+)\/([^/]+)$/;

export function isSiteMcpPath(pathname: string): boolean {
  return pathname === SITE_MCP_PATH;
}

function jsonNoStore(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

function invalidTokenResponse(request: Request, error: IdentityError): Response {
  const metadata = new URL('/.well-known/oauth-protected-resource/mcp', request.url).toString();
  const headers: Record<string, string> = error.status === 401
    ? { 'www-authenticate': `Bearer error="invalid_token", resource_metadata="${metadata}"` }
    : {};
  return jsonNoStore(error.status, { error: { code: error.code, message: error.message } }, headers);
}

/** Fallback RFC 9728 OAuth protected-resource metadata for `/mcp` on standalone hosts. */
export function handleSiteMcpResourceMetadata(
  request: Request,
  config: Pick<IHostConfig, 'authOrigin'>,
): Response | null {
  const { pathname } = new URL(request.url);
  if (pathname !== OAUTH_RESOURCE_METADATA_PATH && pathname !== `${OAUTH_RESOURCE_METADATA_PATH}${SITE_MCP_PATH}`) {
    return null;
  }
  if (!config.authOrigin) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
  }
  const body = {
    resource: `${new URL(request.url).origin}${SITE_MCP_PATH}`,
    authorization_servers: [config.authOrigin],
    bearer_methods_supported: ['header'],
  };
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' },
  });
}

function isActionCallDisabled(config: IHostConfig, pathname: string): boolean {
  const match = SERVER_ACTION_CALL_RE.exec(pathname);
  if (!match) return false;
  const ref = parseTileId(match[1]);
  if (!ref || ref.facet !== 'server') return false;
  const source = mcpPaletteSourceOf(config.providers, ref.pkg);
  return isMcpActionDisabled({
    palette: ref.pkg,
    source,
    tile: ref.tile,
    actionName: match[2],
    disabledDistributions: config.disabledDistributions,
    disabledExtensions: config.disabledExtensions,
    mcpOverrides: config.mcpOverrides,
  });
}

function buildInternalRequest(outer: Request, targetUrl: string, init: RequestInit | undefined): Request {
  const headers = new Headers(init?.headers);
  const auth = outer.headers.get('authorization');
  const cookie = outer.headers.get('cookie');
  if (auth) headers.set('authorization', auth);
  if (cookie) headers.set('cookie', cookie);
  headers.set('origin', new URL(outer.url).origin);
  return new Request(targetUrl, {
    method: init?.method ?? 'GET',
    headers,
    body: init?.body,
    signal: init?.signal,
  });
}

function createContentRulesServer(actions: IMcpServer): IMcpServer {
  return {
    name: 'rules',
    async instructions(): Promise<string | undefined> {
      const listed = await actions.tools();
      return listed.some((tool) => CONTENT_TOOL_NAMES.has(tool.name)) ? BUILTIN_CONTENT_RULES : undefined;
    },
    tools: () => Promise.resolve([]),
    call: (tool) => Promise.resolve({ content: [{ type: 'text', text: `no tool ${tool} here` }], isError: true }),
  };
}

function createSiteCallBridge(
  outerRequest: Request,
  config: IHostConfig,
  dispatchInternal: (inner: Request) => Promise<Response>,
): ISiteOfCall {
  const origin = new URL(outerRequest.url).origin;
  return {
    origin,
    code: null,
    async fetch(path: string, init?: RequestInit): Promise<Response> {
      const resolved = new URL(path, origin);
      if (resolved.origin !== origin) {
        return jsonNoStore(403, { error: { code: 'FORBIDDEN', message: 'Cross-origin MCP callback rejected' } });
      }
      if (resolved.pathname === '/api/server-action/' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
        const listingUrl = `${origin}/api/server-action/`;
        const listed = await dispatchInternal(buildInternalRequest(outerRequest, listingUrl, { ...init, method: 'GET' }));
        return listed.ok ? paletteMcpListing(config, listed) : listed;
      }
      if (isActionCallDisabled(config, resolved.pathname)) {
        return jsonNoStore(403, { error: { code: 'MCP_TOOL_DISABLED', message: 'This MCP tool is disabled by project settings' } });
      }
      return dispatchInternal(buildInternalRequest(outerRequest, resolved.toString(), init));
    },
  };
}

export interface IServeSiteMcpOptions {
  readonly request: Request;
  readonly config: IHostConfig;
  readonly dispatchInternal: (inner: Request) => Promise<Response>;
}

/**
 * Built-in reserved `/mcp` handler served directly by any Mosetta site host.
 * Enforces fail-closed project membership before exposing or invoking tools, and applies
 * server-side `project_mcp_overrides` filtering across both `tools/list` and `tools/call`.
 */
export async function handleSiteMcp(options: IServeSiteMcpOptions): Promise<Response> {
  const { request, config, dispatchInternal } = options;
  if (request.method !== 'POST') {
    return jsonNoStore(405, { error: 'MCP is spoken here by POST' }, { allow: 'POST' });
  }
  if (!request.headers.has('authorization') && crossOrigin(request)) {
    return jsonNoStore(403, { error: { code: 'CROSS_ORIGIN', message: 'Cross-origin cookie requests to /mcp are forbidden' } });
  }
  let caller: Awaited<ReturnType<NonNullable<IHostConfig['identity']>['caller']>>;
  try {
    caller = await config.identity?.caller() ?? null;
  } catch (caught) {
    if (caught instanceof IdentityError) return invalidTokenResponse(request, caught);
    throw caught;
  }
  if (!caller) return signInFirst(request);
  const projectId = config.projectId ?? HOST_PROJECT;
  const member = caller.current.projectId === projectId
    && caller.current.may.some((grant) => grant.projectId === projectId);
  if (!member) {
    return jsonNoStore(403, { error: { code: 'FORBIDDEN', message: 'Not a member of this project' } });
  }
  const body = await boundedBody(request, MCP_MAX_BODY_BYTES);
  if (!body) {
    return jsonNoStore(413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP request exceeds 16 MiB' } });
  }
  const bufferedRequest = new Request(request.url, { method: 'POST', headers: request.headers, body });
  const name = new URL(request.url).hostname;
  const site = createSiteCallBridge(request, config, dispatchInternal);
  const actions = new SiteActionToolsServer(site, { name });
  const rules = createContentRulesServer(actions);
  return McpRpcDispatcher.serve(bufferedRequest, new JoinedMcpServer(name, [actions, rules]));
}
