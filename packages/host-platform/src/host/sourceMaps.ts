import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { allowedPalettesOf } from '../palettes/storeCatalogReader';

interface ISourceMapAccess {
  readonly secret?: string;
  readonly readProjectMap: (projectId: string, key: string) => Promise<string | null>;
}

const encoder = new TextEncoder();
const artifact = /^(?!\.\/)(?!.*\.\.)(?!\/)(?!.*\/\/)(?!.*\/\.\/)[A-Za-z0-9._@/+~-]+\.m?js\.map$/;

function constantTimeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** Creates a strict private-code `.map` reader scoped exclusively to one project's store connectors. */
export function createProjectMapReader(
  providers: readonly IStoreConnector[] | undefined,
  fetchImpl?: typeof fetch,
): (artifactMapKey: string) => Promise<string | null> {
  const privateProviders = (providers ?? []).filter((p) => p.store === 'private-code');
  const hosts = tileHostsOf(privateProviders);
  if (hosts.length === 0) return () => Promise.resolve(null);
  const stores = new StoreConnectors(privateProviders, fetchImpl);
  return async (artifactMapKey: string): Promise<string | null> => {
    if (!artifact.test(artifactMapKey)) return null;
    for (const host of hosts) {
      const allowed = allowedPalettesOf(privateProviders, host, 'private-code');
      if (allowed && ![...allowed].some((pkg) => artifactMapKey.startsWith(pkg + '@'))) continue;
      const handle = stores.pickIn(host, 'private-code', 'get');
      if (!handle) continue;
      try {
        const res = await handle.get(artifactMapKey);
        if (res.ok) return await res.text();
        await res.arrayBuffer().catch(() => undefined);
      } catch {
        // safe: unreachable private store host falls through to next host or missing_map
      }
    }
    return null;
  };
}

function reply(status: number, body: string | null = null): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      ...(status === 405 ? { allow: 'GET' } : {}),
    },
  });
}

/** Read one immutable artifact map from the selected project's private code store. */
export async function readSourceMap(request: Request, access: ISourceMapAccess): Promise<Response> {
  const secret = access.secret?.trim();
  if (!secret || secret.length < 24) return reply(404);
  if (request.method !== 'GET') return reply(405);
  const auth = request.headers.get('authorization') ?? '';
  if (!constantTimeEqual(auth, 'Bearer ' + secret)) return reply(403);
  const query = new URL(request.url).searchParams;
  const projectId = query.get('projectId') ?? '';
  const key = query.get('artifact') ?? '';
  if (!/^[\w-]{1,128}$/.test(projectId) || key.length > 1024 || !artifact.test(key)
    || query.getAll('projectId').length !== 1 || query.getAll('artifact').length !== 1) return reply(400);
  const map = await access.readProjectMap(projectId, key);
  return map === null ? reply(404) : reply(200, map);
}
