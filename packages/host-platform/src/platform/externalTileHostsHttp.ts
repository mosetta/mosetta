import { compareSemverStrings } from '@mosetta/core/catalog';
import { IdentityError } from '@mosetta/identity';
import type { ConnectorHandle } from '@mosetta/stores';
import type {
  IAddExternalTileHostInput,
  IExternalTileHostRecord,
  IUpdateExternalTileHostPatch,
  TAddExternalTileHostResult,
} from '@mosetta/tenancy';
import { SystemPageError } from '../authorities/content/systemPageArtifacts';
import { ExternalCatalog, ExternalCatalogError, MOSETTA_RELEASE_CATALOG } from '../palettes/externalCatalog';
import type { IExternalCatalogRelease } from '../palettes/externalCatalog';
import { putExternalFile, readExternalManifest, readExternalPages } from '../palettes/externalCodeStore';
import { paletteReleaseOffersOf } from '../palettes/paletteReleaseOffers';
import type { IPaletteReleaseOffers } from '../palettes/paletteReleaseOffers';

export const EXTERNAL_TILE_HOSTS_PATH = '/__mosetta__/distributions/external';

export interface IExternalTileHostsHere {
  list(): Promise<readonly IExternalTileHostRecord[]>;
  add(input: IAddExternalTileHostInput): Promise<TAddExternalTileHostResult>;
  update(id: string, patch: IUpdateExternalTileHostPatch): Promise<IExternalTileHostRecord | null>;
  remove(id: string): Promise<boolean>;
  readonly fetchImpl?: typeof fetch;
  readonly trustedBases?: ReadonlySet<string>;
  readonly store?: ConnectorHandle | null;
  readonly consented?: (host: IExternalTileHostRecord) => boolean;
  readonly isConnected?: (palette: string) => Promise<boolean>;
  readonly reviewPages?: (release: IExternalCatalogRelease) => Promise<unknown>;
  readonly installPages?: (release: IExternalCatalogRelease, selection: unknown, host: IExternalTileHostRecord) => Promise<void>;
  readonly connectPages?: (release: IExternalCatalogRelease, selection: unknown, label: string | null) => Promise<IExternalTileHostRecord | null>;
  readonly upgradePages?: (release: IExternalCatalogRelease, host: IExternalTileHostRecord, upgrade: NonNullable<IUpdateExternalTileHostPatch['upgrade']>) => Promise<boolean>;
  readonly resolveSameInstanceOwner?: (release: IExternalCatalogRelease) => string | null;
  readonly connectSameInstancePages?: (input: {
    readonly release: IExternalCatalogRelease;
    readonly owner: string;
    readonly selection: unknown;
    readonly label: string | null;
  }) => Promise<IExternalTileHostRecord | null>;
  readonly attachSameInstance?: (release: IExternalCatalogRelease, owner: string, label: string | null) => Promise<IExternalTileHostRecord | null>;
  readonly approveSameInstance?: (id: string) => Promise<IExternalTileHostRecord | 'CONSENT_REQUIRED' | null>;
  readonly invalidate?: () => void;
  readonly releaseOffers?: (palette: string, source: string, version?: string) => Promise<IPaletteReleaseOffers | null>;
}

interface IExternalActor {
  readonly manage: boolean;
  readonly owner: boolean;
  readonly publish?: boolean;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const fail = (status: number, code: string, message: string): Response => json(status, { error: { code, message } });
const stringOf = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    // fallback: malformed JSON is reported as a bad request
    return null;
  }
}

interface IExternalReviewContext {
  readonly here: IExternalTileHostsHere;
  readonly actor: IExternalActor;
  readonly body: Record<string, unknown>;
}

async function reviewRelease(context: IExternalReviewContext, release: IExternalCatalogRelease, host?: IExternalTileHostRecord): Promise<Response> {
  const { here, actor } = context;
  const { pin, url } = release;
  const offers = paletteReleaseOffersOf(release.publicManifest.entities, release.privateManifest.entities, pin.palette, pin.version);
  const pages = release.pages && actor.publish && here.reviewPages ? await here.reviewPages(release) : undefined;
  return json(200, {
    url, ...pin, tiles: offers.tiles, actions: offers.actions, ...actor,
    ...(pages ? { pages } : {}), ...(host ? { allowServerActions: host.allowServerActions } : {}),
  });
}

async function reviewInstalled(context: IExternalReviewContext): Promise<Response> {
  const { here, actor, body } = context;
  const hosts = await here.list();
  const host = hosts.find((record) => record.id === body.id);
  const pin = host?.pin;
  if (!host?.enabled || !pin || !here.store) return fail(404, 'NOT_FOUND', 'Pinned release not found');
  const [pub, priv, pages] = await Promise.all([
    readExternalManifest(here.store, pin, 'public'), readExternalManifest(here.store, pin, 'private'), readExternalPages(here.store, pin),
  ]);
  if (!pub || !priv) return fail(404, 'NOT_FOUND', 'Pinned release snapshot not found');
  const { url } = host;
  const release: IExternalCatalogRelease = {
    url, pin, pages, index: { version: 1, palettes: {} },
    publicManifest: { version: 1, pkg: pin.palette, release: pin.version, entities: pub },
    privateManifest: { version: 1, pkg: pin.palette, release: pin.version, entities: priv },
  };
  if (body.operation === 'inspectInstalled') return reviewRelease(context, release, host);
  if (!actor.publish) return fail(403, 'NOT_ALLOWED', 'You need permission to publish palette pages');
  if (!pages || !here.installPages) return fail(400, 'NO_PAGE_BUNDLE', 'This release has no installable page bundle');
  await here.installPages(release, body.pages, host);
  return json(200, { host, hosts, ...actor });
}

async function upgradeRelease(context: IExternalReviewContext, catalog: ExternalCatalog, release: IExternalCatalogRelease): Promise<Response> {
  const { here, actor, body } = context;
  if (!actor.owner) return fail(403, 'OWNER_ONLY', 'Only a project owner may upgrade an external palette');
  const host = (await here.list()).find((record) => record.id === body.upgradeId);
  const previous = host?.pin;
  const { pin, url } = release;
  if (!host?.enabled || !previous || host.url !== url || previous.palette !== pin.palette) {
    return fail(409, 'RELEASE_CHANGED', 'Choose a new release of this connected catalog and palette');
  }
  if (compareSemverStrings(pin.version, previous.version) <= 0) return fail(409, 'VERSION_NOT_NEWER', 'Choose a newer release');
  const history = [{ version: previous.version, integrity: previous.integrity }, ...previous.previous ?? []];
  if (history.length > 16) return fail(409, 'RELEASE_LIMIT', 'This connection already retains 16 previous releases');
  const upgrade = { expectedIntegrity: previous.integrity, pin: { ...pin, previous: history } };
  const store = here.store!;
  await catalog.copy(release, (file) => putExternalFile(store, pin, file));
  if (await here.upgradePages?.(release, host, upgrade)) here.invalidate?.();
  else if (!await here.update(host.id, { upgrade })) return fail(409, 'RELEASE_CHANGED', 'The installed release changed during upgrade');
  const hosts = await here.list();
  return json(200, { host: hosts.find((record) => record.id === host.id), hosts, ...actor });
}

function pageSelectionIssue(context: IExternalReviewContext, release: IExternalCatalogRelease): Response | null {
  if (context.body.pages === undefined) return null;
  if (!context.actor.publish) return fail(403, 'NOT_ALLOWED', 'You need permission to publish palette pages');
  if (!release.pages || !context.here.installPages) return fail(400, 'NO_PAGE_BUNDLE', 'This release has no installable page bundle');
  return null;
}

async function addConnection(context: IExternalReviewContext, release: IExternalCatalogRelease): Promise<Response> {
  const { here, actor, body } = context;
  const { pin, url } = release;
  const label = stringOf(body.label) || null;
  const connected = body.pages !== undefined ? await here.connectPages?.(release, body.pages, label) : null;
  if (connected) {
    here.invalidate?.();
    return json(201, { host: connected, hosts: await here.list(), ...actor });
  }
  const added = await here.add({ url, label, pin, allowServerActions: false });
  if (!added.ok) return fail(added.code === 'DUPLICATE_URL' ? 409 : 404, added.code, added.message);
  if (body.pages !== undefined) await here.installPages!(release, body.pages, added.host);
  return json(201, { host: added.host, hosts: await here.list(), ...actor });
}

async function connectSameInstanceRelease(
  context: IExternalReviewContext,
  release: IExternalCatalogRelease,
  owner: string,
): Promise<Response> {
  const { here, actor, body } = context;
  const label = stringOf(body.label) || null;
  const withPages = body.pages !== undefined
    ? await here.connectSameInstancePages?.({ release, owner, selection: body.pages, label })
    : null;
  if (withPages) {
    here.invalidate?.();
    return json(201, { host: withPages, hosts: await here.list(), ...actor });
  }
  const attached = await here.attachSameInstance?.(release, owner, label);
  if (!attached) return fail(404, 'PALETTE_NOT_FOUND', 'Same-instance palette project is unavailable');
  here.invalidate?.();
  return json(201, { host: attached, hosts: await here.list(), ...actor });
}

async function connectRelease(context: IExternalReviewContext, catalog: ExternalCatalog, release: IExternalCatalogRelease): Promise<Response> {
  const { here, actor, body } = context;
  const { pin, url } = release;
  if (await here.isConnected?.(pin.palette)) return fail(409, 'PALETTE_CONNECTED', 'This project already has a palette with that name');
  const attached = await here.list();
  const duplicate = attached.find((host) => host.pin?.palette === pin.palette || (!host.pin && host.url === url));
  const pageIssue = pageSelectionIssue(context, release);
  if (pageIssue) return pageIssue;
  if (body.pages !== undefined && duplicate?.pin?.integrity === pin.integrity && duplicate.enabled) {
    await here.installPages!(release, body.pages, duplicate);
    return json(200, { host: duplicate, hosts: attached, ...actor });
  }
  if (duplicate) return fail(409, 'DUPLICATE_URL', `Palette ${pin.palette} is already connected`);
  const sameOwner = here.resolveSameInstanceOwner?.(release) ?? null;
  if (sameOwner) return connectSameInstanceRelease(context, release, sameOwner);
  const store = here.store!;
  await catalog.copy(release, (file) => putExternalFile(store, pin, file));
  return addConnection(context, release);
}

async function handleCatalog(context: IExternalReviewContext): Promise<Response> {
  const { here, actor, body } = context;
  const catalog = new ExternalCatalog(here.fetchImpl ?? fetch, here.trustedBases ?? new Set([MOSETTA_RELEASE_CATALOG]));
  const url = catalog.normalize(stringOf(body.url));
  if (body.operation === 'catalog') {
    const index = await catalog.index(url);
    const palettes = Object.entries(index.palettes).map(([palette, entry]) => ({
      palette, title: typeof entry.title === 'string' ? entry.title : palette,
      versions: [...new Set([entry.latest, ...entry.versions])], latest: entry.latest,
    }));
    return json(200, { url, palettes, ...actor });
  }
  const release = await catalog.inspect(url, stringOf(body.palette), stringOf(body.version));
  if (body.operation === 'inspect') return reviewRelease(context, release);
  if (body.integrity !== release.pin.integrity) return fail(409, 'RELEASE_CHANGED', 'The release changed. Review it again before connecting.');
  const sameOwner = !body.upgradeId ? (here.resolveSameInstanceOwner?.(release) ?? null) : null;
  if (!sameOwner && !here.store) return fail(503, 'STORE_UNAVAILABLE', 'The project cannot store the release');
  return body.upgradeId ? upgradeRelease(context, catalog, release) : connectRelease(context, catalog, release);
}

async function handlePost(request: Request, here: IExternalTileHostsHere, actor: IExternalActor): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(400, 'BAD_REQUEST', 'A catalog URL is required');
  if (body.allowServerActions === true) return fail(400, 'SEPARATE_CONSENT_REQUIRED', 'Connect the client palette before enabling server actions');
  const context = { here, actor, body };
  try {
    return body.operation === 'inspectInstalled' || body.operation === 'addPages'
      ? await reviewInstalled(context) : await handleCatalog(context);
  } catch (error) {
    if (error instanceof SystemPageError || error instanceof IdentityError) return fail(error.status, error.code, error.message);
    if (error instanceof ExternalCatalogError) return fail(422, 'UNREACHABLE_CATALOG', error.message);
    // fallback: report catalog and store faults without exposing upstream details
    console.warn('[mosetta external catalog] could not finish the request', { reason: error instanceof Error ? error.name : 'unknown' });
    return fail(422, 'CATALOG_FAILED', 'The release could not be read or installed');
  }
}

function patchOf(body: Record<string, unknown> | null): IUpdateExternalTileHostPatch {
  return {
    ...(body?.label !== undefined ? { label: typeof body.label === 'string' ? body.label : null } : {}),
    ...(typeof body?.allowServerActions === 'boolean' ? { allowServerActions: body.allowServerActions } : {}),
    ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
  };
}

async function patchSameInstance(here: IExternalTileHostsHere, actor: IExternalActor, id: string): Promise<Response | null> {
  if (!here.approveSameInstance) return null;
  if (!actor.owner) return fail(403, 'OWNER_ONLY', 'Only a project owner manages external server actions');
  const approved = await here.approveSameInstance(id);
  if (approved === 'CONSENT_REQUIRED') return fail(409, 'CONSENT_REQUIRED', 'Review and save the capabilities of this pinned release first');
  return approved ? json(200, { host: approved, hosts: await here.list(), ...actor }) : null;
}

async function handlePatch(request: Request, here: IExternalTileHostsHere, actor: IExternalActor): Promise<Response> {
  const body = await readJsonBody(request);
  const id = stringOf(body?.id);
  if (!id) return fail(400, 'BAD_REQUEST', 'A catalog connection is required');
  const host = (await here.list()).find((entry) => entry.id === id);
  const patch = patchOf(body);
  if (!host) {
    const sameInstance = patch.allowServerActions === true ? await patchSameInstance(here, actor, id) : null;
    return sameInstance ?? fail(404, 'NOT_FOUND', 'External catalog connection not found');
  }
  if (!actor.owner && (patch.allowServerActions !== undefined || (patch.enabled === true && host.allowServerActions))) {
    return fail(403, 'OWNER_ONLY', 'Only a project owner manages external server actions');
  }
  if (patch.allowServerActions === true && (!host.pin || !here.consented?.(host))) {
    return fail(409, 'CONSENT_REQUIRED', 'Review and save the capabilities of this pinned release first');
  }
  const updated = await here.update(id, patch);
  if (!updated) return fail(404, 'NOT_FOUND', 'External catalog connection not found');
  return json(200, { host: updated, hosts: await here.list(), ...actor });
}

async function handleDelete(request: Request, here: IExternalTileHostsHere, actor: IExternalActor): Promise<Response> {
  const urlId = new URL(request.url).searchParams.get('id');
  const id = stringOf(urlId ?? (await readJsonBody(request))?.id);
  if (!id) return fail(400, 'BAD_REQUEST', 'A catalog connection is required');
  if (!await here.remove(id)) return fail(404, 'NOT_FOUND', 'External catalog connection not found');
  return json(200, { hosts: await here.list(), ...actor });
}

/** Workbench door for reviewing and connecting a pinned HTTPS release and managing its server mode. */
export async function handleExternalTileHosts(
  request: Request,
  here: IExternalTileHostsHere | null | undefined,
  actor: IExternalActor,
): Promise<Response> {
  if (!here) return fail(501, 'NO_EXTERNAL_HOSTS', 'This project does not manage external catalogs here');
  if (request.method === 'GET') return json(200, { hosts: await here.list(), ...actor });
  if (!actor.manage && !actor.owner) return fail(403, 'NOT_ALLOWED', 'You need permission to manage palettes');
  if (request.method === 'POST') return handlePost(request, here, actor);
  if (request.method === 'PATCH') return handlePatch(request, here, actor);
  if (request.method === 'DELETE') return handleDelete(request, here, actor);
  return fail(405, 'METHOD_NOT_ALLOWED', 'Use GET, POST, PATCH, or DELETE');
}
