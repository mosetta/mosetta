// Fail-closed read-only remote HTTP guard ensuring local twin sync never mutates remote sites or reads secret values.
import { DevTwinError } from './twinErrors';

export const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  'list_sites',
  'list_pages',
  'read_page',
  'list_media',
  'read_media',
  'list_scopes',
  'list_blocks',
]);

const SECRETS_ROUTE_RE = /(?:^|\/)__mosetta__\/(?:sites\/[^/]+\/)?secrets(?:\/|$)/i;

async function extractMcpToolName(request: Request): Promise<string | null> {
  try {
    const body = (await request.clone().json()) as {
      readonly method?: unknown;
      readonly params?: { readonly name?: unknown };
    } | null;
    if (body?.method !== 'tools/call') return null;
    return typeof body.params?.name === 'string' ? body.params.name : null;
  } catch {
    // fallback: malformed JSON-RPC body cannot pass the read-only allowlist
    return null;
  }
}

/** Verifies a remote request is strictly read-only and never touches remote secrets or write endpoints. */
export async function assertReadOnlyRemoteRequest(request: Request): Promise<void> {
  const url = new URL(request.url);
  if (SECRETS_ROUTE_RE.test(url.pathname)) {
    throw new DevTwinError(
      'TWIN_WRITE_BLOCKED',
      `Blocked remote secrets endpoint access (${url.pathname}) — local site twin never reads remote secrets`,
    );
  }
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return;
  if (method === 'POST' && url.pathname === '/mcp') {
    const tool = await extractMcpToolName(request);
    if (tool && READ_ONLY_MCP_TOOLS.has(tool)) return;
    throw new DevTwinError(
      'TWIN_WRITE_BLOCKED',
      `Blocked non-read-only remote MCP tool "${tool ?? 'unknown'}" during local site twin sync`,
    );
  }
  throw new DevTwinError(
    'TWIN_WRITE_BLOCKED',
    `Blocked mutating remote HTTP ${method} ${url.pathname} during local site twin sync`,
  );
}

/** Wraps a `fetch` implementation so every remote call passes the fail-closed read-only guard. */
export function createReadOnlyRemoteFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request && !init ? input : new Request(input, init);
    await assertReadOnlyRemoteRequest(request);
    return fetchImpl(request);
  };
}
