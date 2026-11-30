import type {
  IAddExternalTileHostInput,
  IExternalTileHostRecord,
  IUpdateExternalTileHostPatch,
  TAddExternalTileHostResult,
} from '@mosetta/tenancy';
import { ExternalTileHostPolicy } from '../palettes/externalTileHostPolicy';

export const EXTERNAL_TILE_HOSTS_PATH = '/__mosetta__/distributions/external';

export interface IExternalTileHostsHere {
  list(): Promise<readonly IExternalTileHostRecord[]>;
  add(input: IAddExternalTileHostInput): Promise<TAddExternalTileHostResult>;
  update(id: string, patch: IUpdateExternalTileHostPatch): Promise<IExternalTileHostRecord | null>;
  remove(id: string): Promise<boolean>;
  readonly fetchImpl?: typeof fetch;
  readonly allowInsecure?: boolean;
  readonly skipCatalogProbe?: boolean;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    // fallback: malformed JSON payload returns null -> 400
    return null;
  }
}

async function handlePost(request: Request, here: IExternalTileHostsHere, owner: boolean): Promise<Response> {
  const body = await readJsonBody(request);
  const rawUrl = typeof body?.url === 'string' ? body.url : '';
  const normalized = ExternalTileHostPolicy.normalizeUrl(rawUrl, { allowInsecure: here.allowInsecure });
  if (!normalized.ok) return json(400, { error: { code: 'INVALID_URL', message: normalized.message } });

  if (!here.skipCatalogProbe) {
    const probe = await ExternalTileHostPolicy.probeCatalog(normalized.url, here.fetchImpl);
    if (!probe.ok) return json(422, { error: { code: 'UNREACHABLE_CATALOG', message: probe.message } });
  }

  const label = typeof body?.label === 'string' ? body.label : null;
  const allowServerActions = body?.allowServerActions === true;
  const added = await here.add({ url: normalized.url, label, allowServerActions });
  if (!added.ok) {
    const status = added.code === 'DUPLICATE_URL' ? 409 : 404;
    return json(status, { error: { code: added.code, message: added.message } });
  }
  const hosts = await here.list();
  return json(201, { host: added.host, hosts, owner });
}

async function handlePatch(request: Request, here: IExternalTileHostsHere, owner: boolean): Promise<Response> {
  const body = await readJsonBody(request);
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!id) return json(400, { error: { code: 'BAD_REQUEST', message: '"id" is required' } });
  const patch: IUpdateExternalTileHostPatch = {
    ...(body?.label !== undefined ? { label: typeof body.label === 'string' ? body.label : null } : {}),
    ...(typeof body?.allowServerActions === 'boolean' ? { allowServerActions: body.allowServerActions } : {}),
    ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
  };
  const updated = await here.update(id, patch);
  if (!updated) return json(404, { error: { code: 'NOT_FOUND', message: 'External tile host not found' } });
  const hosts = await here.list();
  return json(200, { host: updated, hosts, owner });
}

async function handleDelete(request: Request, here: IExternalTileHostsHere, owner: boolean): Promise<Response> {
  const urlId = new URL(request.url).searchParams.get('id')?.trim();
  const body = urlId ? null : await readJsonBody(request);
  const id = urlId || (typeof body?.id === 'string' ? body.id.trim() : '');
  if (!id) return json(400, { error: { code: 'BAD_REQUEST', message: '"id" is required' } });
  const removed = await here.remove(id);
  if (!removed) return json(404, { error: { code: 'NOT_FOUND', message: 'External tile host not found' } });
  const hosts = await here.list();
  return json(200, { hosts, owner });
}

/** HTTP handler for `/__mosetta__/distributions/external` (list/add/toggle/remove external URL tile hosts). */
export async function handleExternalTileHosts(
  request: Request,
  here: IExternalTileHostsHere | null | undefined,
  owner: boolean,
): Promise<Response> {
  if (!here) return json(501, { error: { code: 'NO_EXTERNAL_HOSTS', message: 'this site does not manage external tile hosts here' } });
  if (request.method === 'GET') {
    const hosts = await here.list();
    return json(200, { hosts, owner });
  }
  if (!owner) {
    return json(403, { error: { code: 'OWNER_ONLY', message: 'only an owner of the project manages external tile hosts' } });
  }
  if (request.method === 'POST') return handlePost(request, here, owner);
  if (request.method === 'PATCH') return handlePatch(request, here, owner);
  if (request.method === 'DELETE') return handleDelete(request, here, owner);
  return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET, POST, PATCH, or DELETE' } });
}
