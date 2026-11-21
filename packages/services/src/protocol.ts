import type { IServiceTechnicalPort } from './serviceTechnicalIo';
// SERVICES: connection/installations remain the two hosts' technical protocol. Human action
// invocation and callbacks cross a trusted request-local port; HTTP connection keys and claims
// never authenticate a person. A publisher receives safe delegated context and a private Fetcher.
//
// Connecting is the two hosts' handshake:
//   consumer  POST /__mosetta__/services {publisher, brand, version, grant}   (the site's owner)
//     → publisher  POST /.well-known/mosetta/installations {consumer, brand, version, grant, person, proof}
//         → consumer  GET /.well-known/mosetta/installations/<proof>   the request is truly this site's
//         → the publisher's own code decides: its palette's action `<brand>/service.install`
//     ← {installation, key}: the publisher keeps the key's hash, the consumer the key
// Either side ends it: the consumer forgets the key and tells the publisher; the publisher marks the
// installation (its own code may: the table is in its site's database) and the key stops working.
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, encodeSite, fullServerTileId, IDENTITY_HEADER, serverActionRoute, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { workbenchRolesOf } from '@mosetta/content/workbench';
import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import { signToken, verifyToken } from '@mosetta/host-platform/tokens';
import type { ISession } from '@mosetta/host-platform/tokens';
import type { IServiceInvocationPort } from './serviceInvocation';

import { INSTALLATIONS_PATH, REPOSITORIES_GRANT, SERVICES_PATH } from '@mosetta/host-platform/host';
import type { IDefaultService, IServiceConnection, IServicesComposition } from '@mosetta/host-platform/host';
export { INSTALLATIONS_PATH, REPOSITORIES_GRANT, SERVICES_PATH };
export type { IDefaultService, IServiceConnection, IServicesComposition };
/** a connection's key, as the publisher gave it: `msi_<installation>.<secret>` */
export const INSTALLATION_KEY_PREFIX = 'msi_';
/** Reserved legacy HTTP word: stripped at admission, never a human identity source. */
export const SERVICE_PERSON_HEADER = 'x-mosetta-service-person';
/** Reserved legacy credential-bearing site word; not accepted by private invocation. */
export const SERVICE_SITE_HEADER = 'x-mosetta-service-site';
/** the block the call comes from, as the consumer's runner read it off the consumer's page (as BLOCK_HEADER) */
export const SERVICE_BLOCK_HEADER = 'x-mosetta-service-block';
/** the most a block may weigh on the way — settings are a block's words, not its media */
const SERVICE_BLOCK_MAX = 48 * 1024;
/** the server tile a palette offers itself as a service by, and the action that decides who connects */
export const SERVICE_TILE = 'service';
export const INSTALL_ACTION = 'install';
/**
 * The host's own doors a service may be granted beside the site's palettes (a grant names them as
 * these words): making a draft's preview link, a place in the site's media store — what the editor's
 * tools ask of the host for the person.
 */
export const PREVIEWS_GRANT = '@previews';
export const MEDIA_GRANT = '@media';
/** The connection permits code callbacks; the child's code.edit/code.release still gate every API call. */
export const CODE_GRANT = '@code';
/** the person's own repositories the platform's GitHub app reads — the site's door, for that person */
/** Reserved legacy code-key word; private invocation carries only safe code routing metadata. */
export const SERVICE_CODE_HEADER = 'x-mosetta-service-code';

const PROOF_PREFIX = 'msp_';
const PROOF_TTL_SECONDS = 5 * 60;
const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;
// a palette's brand — short enough for the host to keep its connection by name (SERVICE_<BRAND>)
const BRAND_RE = /^[a-z][a-z0-9-]{0,54}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,40})?$/;
const GRANT_RE = /^(?:@(?:previews|media|code|repositories)|[a-z][a-z0-9-]{0,62}(?:\/[a-z][A-Za-z0-9]{0,63})?)$/;
const GRANT_MAX = 32;
const ACTION_RE = /^\/api\/server-action\/(_ns_([a-z0-9-]+)_t_server_n_([A-Za-z0-9]+)_v_[A-Za-z0-9_]+)\/([A-Za-z0-9_]+)$/;
const LISTING_PATH = '/api/server-action/';

// ---- shared ---------------------------------------------------------------------------------

/** an action call's address, read: the module, its palette (brand) and tile, the action */
export function actionOfPath(pathname: string): { fullId: string; brand: string; tile: string; action: string } | null {
  const match = ACTION_RE.exec(pathname);
  return match ? { fullId: match[1], brand: match[2], tile: match[3], action: match[4] } : null;
}

/** whether a grant lets a module be called: its whole palette named, or the palette's tile */
export const grantAllows = (grant: readonly string[], brand: string, tile: string): boolean => grant.includes(brand) || grant.includes(`${brand}/${tile}`);

/** a grant as sent: palettes or their tiles, a few at most — null when it is not one */
export function grantOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > GRANT_MAX || !value.every((g): g is string => typeof g === 'string' && GRANT_RE.test(g))) return null;
  return [...new Set(value)];
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const refusal = (status: number, code: string, message?: string): Response => json(status, { error: { code, ...(message ? { message } : {}) } });

const seconds = (now: Date): number => Math.floor(now.getTime() / 1000);

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const hashOf = async (key: string): Promise<string> => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));

/** Unverified contact metadata on an installation record; never an identity or permission source. */
export interface IServicePerson {
  /** Contact identifier supplied by the consumer; never used to authorize human operations. */
  readonly id: string;
  readonly via: string;
  readonly login: string;
  readonly email?: string;
}

function personOf(value: unknown): IServicePerson | null {
  const raw = value as Partial<IServicePerson> | null;
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id || typeof raw.via !== 'string' || typeof raw.login !== 'string' || !raw.login) return null;
  return {
    id: raw.id.slice(0, 100),
    via: raw.via.slice(0, 40),
    login: raw.login.slice(0, 100),
    ...(typeof raw.email === 'string' ? { email: raw.email.slice(0, 200) } : {}),
  };
}

// ---- what the host gives the services ----------------------------------------------------------

/** the consumer's connections, kept where no code of the site reads them */
export interface IServiceConnections {
  list(): Promise<IServiceConnection[]>;
  get(brand: string): Promise<IServiceConnection | null>;
  put(connection: IServiceConnection): Promise<void>;
  remove(brand: string): Promise<boolean>;
  /** the owner ended a service the host gives every site: it stays ended — the host connects it no more */
  decline(brand: string, by: string): Promise<void>;
  /** the brands the owner ended so — a connection made again takes the word back */
  declined(): Promise<Set<string>>;
}

/** an installation of one of this site's palettes at another site, as the publisher keeps it */
export interface IInstallation {
  readonly id: string;
  readonly keyHash: string;
  readonly consumer: string;
  readonly brand: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly person: IServicePerson | null;
  /** `active`; `removed` — the consumer ended it; anything else (its code's `revoked`) — refused */
  readonly status: string;
  readonly createdAt: string;
}

/** the publisher's installations */
export interface IInstallations {
  create(installation: IInstallation): Promise<void>;
  byId(id: string): Promise<IInstallation | null>;
  /** every installation, the newest first — who uses the site's services */
  list(): Promise<IInstallation[]>;
  setStatus(id: string, status: string): Promise<void>;
}

/** what the services need of the host serving them */
export interface IServiceMutationSession {
  readonly host: IServicesHost;
  finish(): Promise<void>;
}
/** Trusted event-only factories; these ports are never application env or HTTP authority. */
export interface IServiceManagementPort {
  human(request: Request): Promise<IServiceMutationSession>;
  defaults(wanted: IDefaultService): Promise<IServiceMutationSession>;
}
export interface IServicesHost {
  /** Root-only one-use technical proof and local SQL fence. No human identity authority. */
  readonly technical?: IServiceTechnicalPort | null;
  readonly management?: IServiceManagementPort | null;
  /** A request-local trusted same-installation bridge; absent means human handoff is unavailable. */
  readonly invocation?: IServiceInvocationPort | null;
  /** the site's composition — none: a service's actions are forwarded, its blocks are the site's own business */
  readonly composition?: IServicesComposition | null;
  /** Only the technical connection-confirmation proof uses this host secret. */
  readonly secret: string | null;
  /** this site's connections — the consumer's side; none: it takes no services */
  readonly connections: IServiceConnections | null;
  /** this site's installations — the publisher's side; none: it offers no services */
  readonly installations: IInstallations | null;
  /** the way to another site */
  readonly fetch: typeof fetch;
  /** an action of this site's own run as the host asks (the publisher's `install`) */
  readonly runAction: ((request: Request) => Promise<Response>) | null;
  /** the services the host gives every site of its own (the platform's assistant) — the list says which */
  readonly defaults?: readonly IDefaultService[];
  readonly now?: () => Date;
}

// ---- the consumer's connections, held by the host -----------------------------------------------

/** the parts a service plays in a workbench (@mosetta/content/workbench), each an action of its: `<tile>.<action>` */
export type IWorkbenchRoles = TWorkbenchRoles;

const rolesOf = workbenchRolesOf;

/** where a host keeps what only it may read — the site's secrets, in the host's own scope */
export interface IHeldValues {
  hold(projectId: string, name: string, value: string, by: string | null): Promise<void>;
  held(projectId: string, name: string): Promise<string | null>;
  heldNames(projectId: string): Promise<string[]>;
  release(projectId: string, name: string): Promise<boolean>;
}

const CONNECTION_PREFIX = 'SERVICE_';
const nameOfBrand = (brand: string): string => `${CONNECTION_PREFIX}${brand.toUpperCase().replace(/-/g, '_')}`;
/** the owner's word that a service the host gives every site stays ended here */
const DECLINED_PREFIX = 'NO_SERVICE_';
const declinedNameOf = (brand: string): string => `${DECLINED_PREFIX}${brand.toUpperCase().replace(/-/g, '_')}`;
/** how long an isolate believes which services a site takes — every action call asks */
const NAMES_TTL_MS = 15_000;
const namesKept = new Map<string, { at: number; names: Set<string> }>();

function connectionOf(raw: string | null): IServiceConnection | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Partial<IServiceConnection>;
    const grant = grantOf(c.grant);
    if (typeof c.brand !== 'string' || typeof c.publisher !== 'string' || typeof c.installation !== 'string' || typeof c.key !== 'string' || !grant) return null;
    const roles = rolesOf(c.workbench);
    return {
      brand: c.brand, publisher: c.publisher, installation: c.installation, key: c.key, version: String(c.version ?? ''), grant, at: String(c.at ?? ''), by: String(c.by ?? ''),
      ...(roles ? { workbench: roles } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The consumer's connections, each kept sealed as the host's own value (`SERVICE_<BRAND>`): no
 * module of the site reads it, no setting of the site's names it. Which brands are taken is believed
 * a few seconds — every action call asks.
 */
export function connectionsOver(values: IHeldValues, projectId: string, now: () => number = () => Date.now(), cacheMs = NAMES_TTL_MS): IServiceConnections {
  const held = async (): Promise<Set<string>> => {
    const kept = namesKept.get(projectId);
    if (cacheMs > 0 && kept && now() - kept.at < cacheMs) return kept.names;
    const found = new Set((await values.heldNames(projectId)).filter((name) => name.startsWith(CONNECTION_PREFIX) || name.startsWith(DECLINED_PREFIX)));
    namesKept.set(projectId, { at: now(), names: found });
    return found;
  };
  const names = async (): Promise<Set<string>> => new Set([...await held()].filter((name) => name.startsWith(CONNECTION_PREFIX)));
  const get = async (brand: string): Promise<IServiceConnection | null> => {
    const name = nameOfBrand(brand);
    if (!(await names()).has(name)) return null;
    const found = connectionOf(await values.held(projectId, name));
    return found?.brand === brand ? found : null;
  };
  return {
    get,
    async list() {
      const found = await Promise.all([...await names()].map((name) => values.held(projectId, name).then(connectionOf)));
      return found.filter((c): c is IServiceConnection => c !== null).sort((a, b) => a.brand.localeCompare(b.brand));
    },
    async put(connection) {
      await values.hold(projectId, nameOfBrand(connection.brand), JSON.stringify(connection), connection.by);
      // connected again: the owner's earlier "no" is taken back
      if ((await held()).has(declinedNameOf(connection.brand))) await values.release(projectId, declinedNameOf(connection.brand));
      namesKept.delete(projectId);
    },
    async remove(brand) {
      const removed = await values.release(projectId, nameOfBrand(brand));
      namesKept.delete(projectId);
      return removed;
    },
    async decline(brand, by) {
      await values.hold(projectId, declinedNameOf(brand), JSON.stringify({ brand, by }), by);
      namesKept.delete(projectId);
    },
    async declined() {
      const found = await Promise.all([...await held()].filter((name) => name.startsWith(DECLINED_PREFIX)).map((name) => values.held(projectId, name)));
      return new Set(found.flatMap((raw) => {
        try {
          const brand = (JSON.parse(raw ?? 'null') as { brand?: unknown } | null)?.brand;
          return typeof brand === 'string' ? [brand] : [];
        } catch {
          return [];
        }
      }));
    },
  };
}

// ---- the publisher's installations in its site's database --------------------------------------

const INSTALLATIONS_TABLE = `CREATE TABLE IF NOT EXISTS mosetta_installations (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  consumer TEXT NOT NULL,
  brand TEXT NOT NULL,
  version TEXT NOT NULL,
  grant_list TEXT NOT NULL,
  person TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

const INSTALLATION_COLUMNS = 'id, key_hash, consumer, brand, version, grant_list, person, status, created_at';
/** how many installations the list shows — the newest */
const INSTALLATIONS_LISTED = 500;

function installationOfRow(columns: readonly string[], row: readonly unknown[]): IInstallation {
  const at = (name: string) => row[columns.indexOf(name)];
  const parse = (value: unknown): unknown => {
    try {
      return typeof value === 'string' ? JSON.parse(value) : null;
    } catch {
      return null;
    }
  };
  return {
    id: String(at('id')),
    keyHash: String(at('key_hash')),
    consumer: String(at('consumer')),
    brand: String(at('brand')),
    version: String(at('version')),
    grant: grantOf(parse(at('grant_list'))) ?? [],
    person: personOf(parse(at('person'))),
    status: String(at('status')),
    createdAt: String(at('created_at')),
  };
}

/**
 * The installations as rows of the publisher site's own database: its palette's code reads them
 * (who uses the service, how much) and may end one (`status`); the key is kept as its hash only.
 */
export function installationsOver(database: () => IDatabaseRpc): IInstallations {
  let ready: Promise<unknown> | null = null;
  const db = async () => {
    const stub = database();
    ready ??= stub.query(INSTALLATIONS_TABLE, []).catch((e: unknown) => {
      ready = null;
      throw e;
    });
    await ready;
    return stub;
  };
  return {
    async create(i) {
      await (await db()).query(
        'INSERT INTO mosetta_installations (id, key_hash, consumer, brand, version, grant_list, person, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [i.id, i.keyHash, i.consumer, i.brand, i.version, JSON.stringify(i.grant), i.person ? JSON.stringify(i.person) : null, i.status, i.createdAt],
      );
    },
    async byId(id) {
      const { columns, rows } = await (await db()).query(`SELECT ${INSTALLATION_COLUMNS} FROM mosetta_installations WHERE id = ?`, [id]);
      return rows[0] ? installationOfRow(columns, rows[0]) : null;
    },
    async list() {
      const { columns, rows } = await (await db()).query(`SELECT ${INSTALLATION_COLUMNS} FROM mosetta_installations ORDER BY created_at DESC LIMIT ${INSTALLATIONS_LISTED}`, []);
      return rows.map((row) => installationOfRow(columns, row));
    },
    async setStatus(id, status) {
      await (await db()).query('UPDATE mosetta_installations SET status = ? WHERE id = ?', [status, id]);
    },
  };
}

/** the installation a key stands for — null: not a key of this site's, or not this one */
async function installationOf(key: string, installations: IInstallations): Promise<IInstallation | null> {
  const id = /^msi_(ins_[a-f0-9]{32})\.[A-Za-z0-9_-]{32,}$/.exec(key)?.[1];
  if (!id) return null;
  const found = await installations.byId(id);
  return found && found.keyHash === await hashOf(key) ? found : null;
}

const keyOfRequest = (request: Request): string | null => /^Bearer\s+(msi_\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;

// ---- the consumer: connecting, the list, disconnecting ----------------------------------------

const proofAudience = (host: string): string => `service-proof:${host.toLowerCase()}`;

/** what a connection asks, as the consumer sent it to the publisher and signs it */
interface IAsked {
  readonly publisher: string;
  readonly brand: string;
  readonly version: string;
  readonly grant: readonly string[];
}

const sameAsked = (a: IAsked, b: Partial<IAsked>): boolean => a.publisher === b.publisher && a.brand === b.brand && a.version === b.version
  && Array.isArray(b.grant) && a.grant.length === b.grant.length && a.grant.every((g, i) => b.grant![i] === g);

/** a service another site offers, as the consent shows it */
interface IOffer {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly grant: readonly string[];
  readonly workbench?: IWorkbenchRoles;
}

/** the services a site's list of its offers names, each checked — what is not one is left out */
function offersIn(listed: { services?: unknown }): IOffer[] {
  return (Array.isArray(listed.services) ? listed.services as Record<string, unknown>[] : []).flatMap((service) => {
    const grant = grantOf(service.grant);
    if (typeof service.brand !== 'string' || !BRAND_RE.test(service.brand) || typeof service.version !== 'string' || !VERSION_RE.test(service.version) || !grant) return [];
    const roles = rolesOf(service.workbench);
    return [{
      brand: service.brand,
      version: service.version,
      title: typeof service.title === 'string' ? service.title.slice(0, 200) : service.brand,
      ...(typeof service.description === 'string' ? { description: service.description.slice(0, 2000) } : {}),
      grant,
      ...(roles ? { workbench: roles } : {}),
    }];
  });
}

/** the publisher's offer of a palette at the version asked — null: it offers none such (or did not say) */
async function offerOf(asked: { publisher: string; brand: string; version: string }, host: IServicesHost): Promise<IOffer | null> {
  try {
    const res = await host.fetch(`${asked.publisher}${LISTING_PATH}`, { headers: { accept: 'application/json' } });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return offersIn(await res.json() as { services?: unknown }).find((offer) => offer.brand === asked.brand && offer.version === asked.version) ?? null;
  } catch {
    return null;
  }
}

/** what another site offers as services — its own palettes that say so, the newest version each (what the consent shows) */
async function offeredBy(publisher: string, host: IServicesHost): Promise<Response> {
  if (!ORIGIN_RE.test(publisher)) return refusal(400, 'BAD_REQUEST', 'publisher: a site\'s origin, https://host');
  let listed: { services?: unknown } | null;
  try {
    const res = await host.fetch(`${publisher}${LISTING_PATH}`, { headers: { accept: 'application/json' } });
    listed = res.ok ? await res.json() as { services?: unknown } : null;
  } catch {
    listed = null;
  }
  if (!listed) return refusal(502, 'PUBLISHER_UNREACHABLE', `${publisher} did not say what it offers`);
  return json(200, { publisher, offered: offersIn(listed) });
}

/**
 * The handshake of a connection, the consumer's side: the request signed, the publisher asked, its
 * key kept sealed, the part the service plays in the workbench taken from its offer, its blocks in
 * the site's composition.
 */
async function connectService(asked: IAsked, url: URL, session: Pick<ISession, 'sub' | 'via' | 'login'> & Partial<Pick<ISession, 'exp'>>, host: IServicesHost): Promise<Response> {
  const connections = host.connections!;
  if (!host.secret) return refusal(501, 'NO_SESSION_KEY');
  const now = host.now?.() ?? new Date();
  const proof = `${PROOF_PREFIX}${await signToken({ aud: proofAudience(url.hostname), jti: crypto.randomUUID(), ...asked, exp: Math.min(seconds(now) + PROOF_TTL_SECONDS, session.exp ?? Number.MAX_SAFE_INTEGER) }, host.secret)}`;
  if (!host.technical) return refusal(501, 'TECHNICAL_IO_UNAVAILABLE');
  const attempt = await host.technical.outgoing({ consumer: url.origin, ...asked, proof });
  try {
    let answer: Response;
    try {
      answer = await host.fetch(`${asked.publisher}${INSTALLATIONS_PATH}`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ consumer: url.origin, brand: asked.brand, version: asked.version, grant: asked.grant, person: { id: session.sub, via: session.via, login: session.login }, proof }),
      });
    } catch (e) {
      await attempt.uncertain();
      return refusal(502, 'PUBLISHER_UNREACHABLE', String((e as Error)?.message ?? e));
    }
    const said = await answer.json().catch(() => null) as { installation?: unknown; key?: unknown; error?: { code?: unknown; message?: unknown } } | null;
    if (!answer.ok || typeof said?.installation !== 'string' || typeof said.key !== 'string' || !said.key.startsWith(INSTALLATION_KEY_PREFIX)) {
      if (answer.status >= 400 && answer.status < 500) await attempt.finish().catch(() => attempt.uncertain());
      else await attempt.uncertain();
      const code = typeof said?.error?.code === 'string' ? said.error.code : `PUBLISHER_${answer.status}`;
      return refusal(answer.ok ? 502 : answer.status === 403 ? 403 : 502, code, typeof said?.error?.message === 'string' ? said.error.message : 'the publisher did not connect the service');
    }
    // the part it plays in the workbench, as the publisher offers this version
    const offer = await offerOf(asked, host);
    const connection: IServiceConnection = {
      ...asked, installation: said.installation, key: said.key, at: now.toISOString(), by: session.login,
      ...(offer?.workbench ? { workbench: offer.workbench } : {}),
    };
    const older = await connections.get(asked.brand);
    await connections.put(connection);
    // The installation and sealed connection are definite; later composition has its own human fence.
    await attempt.finish();
    // the connection it takes the place of ended: its publisher is told (the new key took its place)
    if (older && older.installation !== connection.installation) {
      await host.fetch(`${older.publisher}${INSTALLATIONS_PATH}`, { method: 'DELETE', redirect: 'manual', headers: { authorization: `Bearer ${older.key}` } })
        .then((res) => res.body?.cancel())
        .catch((e: unknown) => console.warn(`services: ${older.publisher} was not told ${older.installation} ended`, e));
    }
    // its blocks join the site's — where the composition knows the palette
    const composed = host.composition
      ? await host.composition.attach(connection).catch((e: unknown) => {
        console.warn(`services: ${asked.brand} did not join the site's composition`, e);
        return false;
      })
      : false;
    const { key: _key, ...shown } = connection;
    return json(200, { ok: true, service: shown, composed });
  } catch (error) {
    await attempt.uncertain(); throw error;
  }
}

/** an installation this site stopped serving — its owner's word, taken back by serving it again */
const REVOKED = 'revoked';

/** a connection as its publisher sees it now: `active`, ended (`removed`, its code's word), or not known there */
async function stateAtPublisher(connection: IServiceConnection, host: IServicesHost): Promise<string> {
  try {
    const res = await host.fetch(`${connection.publisher}${INSTALLATIONS_PATH}`, { redirect: 'manual', headers: { accept: 'application/json', authorization: `Bearer ${connection.key}` } });
    if (res.status === 401) {
      await res.body?.cancel();
      return 'unknown';
    }
    const said = res.ok ? await res.json().catch(() => null) as { status?: unknown } | null : null;
    if (!res.ok) await res.body?.cancel();
    return typeof said?.status === 'string' ? said.status.slice(0, 40) : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

/** an installation as the publisher's editors see it — never its key's hash */
const shownInstallation = ({ keyHash: _hash, ...shown }: IInstallation) => shown;

/**
 * Who uses this site's services — its installations at other sites — for its editors (GET
 * ?installations); its owner stops serving one (DELETE ?installation=) and serves it again (PUT
 * ?installation=). The consumer sees a stopped one refused.
 */
async function handleOwnInstallations(request: Request, url: URL, host: IServicesHost, owner: boolean): Promise<Response> {
  const installations = host.installations;
  if (request.method === 'GET') return json(200, { installations: installations ? (await installations.list()).map(shownInstallation) : [], mayChange: owner });
  if (!owner) return refusal(403, 'OWNER_ONLY', 'the site\'s owner stops and resumes serving a site');
  if (!installations) return refusal(404, 'NO_SUCH_INSTALLATION');
  const found = await installations.byId(url.searchParams.get('installation') ?? '');
  if (!found) return refusal(404, 'NO_SUCH_INSTALLATION');
  if (request.method === 'DELETE') {
    if (found.status === 'active') await installations.setStatus(found.id, REVOKED);
    return json(200, { ok: true, installation: shownInstallation({ ...found, status: found.status === 'active' ? REVOKED : found.status }) });
  }
  if (request.method === 'PUT') {
    // only one this site stopped serving comes back — one its consumer ended stays ended
    if (found.status !== REVOKED) return refusal(409, 'NOT_STOPPED', `the installation is ${found.status}`);
    await installations.setStatus(found.id, 'active');
    return json(200, { ok: true, installation: shownInstallation({ ...found, status: 'active' }) });
  }
  return refusal(405, 'METHOD');
}

/**
 * The site's services, for its editors: GET — the list (no keys; `?check` asks each publisher how
 * the connection stands), what the host gives every site, whether the person may change them; its
 * owner connects one (POST {publisher, brand, version, grant}) and ends one (DELETE ?brand=). GET
 * ?publisher= — what another site offers. The publisher's side — who uses this site's services —
 * under ?installations / ?installation=.
 */
export async function handleServices(request: Request, host: IServicesHost, session: ISession, owner: boolean): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.has('installations') || url.searchParams.has('installation')) return handleOwnInstallations(request, url, host, owner);
  const connections = host.connections;
  if (!connections) return refusal(501, 'NO_SERVICES', 'this host keeps no services');
  if (request.method === 'GET') {
    const asked = url.searchParams.get('publisher');
    if (asked !== null) return offeredBy(asked, host);
    const [list, declined] = await Promise.all([connections.list(), connections.declined()]);
    const states = url.searchParams.has('check') ? await Promise.all(list.map((c) => stateAtPublisher(c, host))) : null;
    return json(200, {
      services: list.map(({ key: _key, ...shown }, i) => ({
        ...shown,
        ...(states ? { state: states[i] } : {}),
        ...((host.defaults ?? []).some((d) => d.brand === shown.brand && d.publisher === shown.publisher) ? { byDefault: true } : {}),
      })),
      // what the host gives every site, and whether this one's owner ended it
      defaults: (host.defaults ?? []).filter((d) => d.publisher !== url.origin).map((d) => ({
        publisher: d.publisher,
        brand: d.brand,
        connected: list.some((c) => c.brand === d.brand && c.publisher === d.publisher),
        declined: declined.has(d.brand),
      })),
      mayChange: owner,
    });
  }
  if (!owner) return refusal(403, 'OWNER_ONLY', 'the site\'s owner connects and ends services');
  if (request.method === 'DELETE') {
    const brand = url.searchParams.get('brand') ?? '';
    const connection = await connections.get(brand);
    if (!connection) return refusal(404, 'NO_SUCH_SERVICE');
    // the publisher is told; ending it here does not wait for its word
    await host.fetch(`${connection.publisher}${INSTALLATIONS_PATH}`, { method: 'DELETE', redirect: 'manual', headers: { authorization: `Bearer ${connection.key}` } })
      .then((res) => res.body?.cancel())
      .catch((e: unknown) => console.warn(`services: ${connection.publisher} was not told ${brand} ended`, e));
    await connections.remove(brand);
    // one the host gives every site stays ended: the owner said no
    if ((host.defaults ?? []).some((d) => d.brand === brand)) await connections.decline(brand, session.login);
    await host.composition?.detach(brand).catch((e: unknown) => console.warn(`services: ${brand} stayed in the site's composition`, e));
    return json(200, { ok: true, brand });
  }
  if (request.method !== 'POST') return refusal(405, 'METHOD');
  if (!host.secret) return refusal(501, 'NO_SESSION_KEY');
  let body: { publisher?: unknown; brand?: unknown; version?: unknown; grant?: unknown };
  try {
    body = await request.json() as typeof body;
  } catch {
    return refusal(400, 'BAD_REQUEST', 'a JSON body: {publisher, brand, version, grant}');
  }
  const grant = grantOf(body.grant ?? []);
  if (typeof body.publisher !== 'string' || !ORIGIN_RE.test(body.publisher)) return refusal(400, 'BAD_REQUEST', 'publisher: the publishing site\'s origin, https://host');
  if (typeof body.brand !== 'string' || !BRAND_RE.test(body.brand)) return refusal(400, 'BAD_REQUEST', 'brand: the palette\'s brand');
  if (typeof body.version !== 'string' || !VERSION_RE.test(body.version)) return refusal(400, 'BAD_REQUEST', 'version: the palette\'s released version, X.Y.Z');
  if (!grant) return refusal(400, 'BAD_REQUEST', `grant: up to ${GRANT_MAX} palettes or palette/tile of this site the service may call`);
  if (body.publisher === url.origin) return refusal(400, 'BAD_REQUEST', 'a site takes its own palettes as code, not as a service');
  return connectService({ publisher: body.publisher, brand: body.brand, version: body.version, grant }, url, session, host);
}

/** a service every site of a host takes (the platform's assistant): whose, and which palette */
/** how long a default service that could not be connected is left alone before it is tried again */
const DEFAULT_RETRY_MS = 5 * 60_000;
const defaultsTried = new Map<string, number>();
/** Deduplicate concurrent default-service connects for the same site and brand inside one isolate. */
const defaultsInFlight = new Map<string, Promise<void>>();

/** how long an isolate believes what a publisher offers — every editor's visit asks */
const OFFER_TTL_MS = 5 * 60_000;
const offersKept = new Map<string, { at: number; offer: IOffer | null }>();

/** a publisher's newest offer of a palette, believed a few minutes — null: it offers none (or did not answer) */
async function offeredNow(wanted: IDefaultService, host: IServicesHost, now: number): Promise<IOffer | null> {
  const key = `${wanted.publisher}|${wanted.brand}`;
  const kept = offersKept.get(key);
  if (kept && now - kept.at < OFFER_TTL_MS) return kept.offer;
  let offer: IOffer | null = null;
  try {
    const res = await host.fetch(`${wanted.publisher}${LISTING_PATH}`, { headers: { accept: 'application/json' } });
    if (res.ok) offer = offersIn(await res.json() as { services?: unknown }).find((o) => o.brand === wanted.brand) ?? null;
    else await res.body?.cancel();
  } catch (e) {
    console.warn(`services: ${wanted.publisher} did not say what it offers`, e);
  }
  offersKept.set(key, { at: now, offer });
  return offer;
}

/** whether version `a` is older than `b` (X.Y.Z) */
const olderThan = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0].split('.').map(Number));
  for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

/**
 * The services every site of this host takes, connected to this one where they are not yet — and
 * moved to the newest version their publisher offers where they are connected at an older one — with
 * what that version asks. The host's word, not the site owner's: asked when an editor opens the
 * workbench, so a new site takes them on its first visit and every other site on its next one. The
 * publisher is told an older connection ended. One that does not answer is tried again minutes later.
 */
export async function connectDefaults(url: URL, session: Pick<ISession, 'sub' | 'via' | 'login'>, defaults: readonly IDefaultService[], host: IServicesHost, now = Date.now()): Promise<void> {
  if (!host.connections || !host.secret) return;
  for (const wanted of defaults) {
    if (wanted.publisher === url.origin) continue;
    const at = `${url.host}|${wanted.brand}`;
    const running = defaultsInFlight.get(at);
    if (running) {
      await running;
      continue;
    }
    if ((defaultsTried.get(at) ?? 0) > now) continue;
    const work = (async () => {
      const started = Date.now();
      let mutation: IServiceMutationSession | null = null;
      try {
        // the site's owner ended it: it stays ended
        if ((await host.connections!.declined()).has(wanted.brand)) return;
        const held = await host.connections!.get(wanted.brand);
        const offer = await offeredNow(wanted, host, now);
        if (!offer) {
          if (!held) console.warn(JSON.stringify({ tag: 'mosetta:telemetry', event: 'services.defaults.no_offer', host: url.host, brand: wanted.brand, publisher: wanted.publisher, durationMs: Date.now() - started }));
          return;
        }
        if (held && (held.publisher !== wanted.publisher || !olderThan(held.version, offer.version))) return;
        defaultsTried.set(at, now + DEFAULT_RETRY_MS);
        mutation = await host.management?.defaults(wanted) ?? null;
        if (!mutation) throw new Error('A private service management adapter is required');
        const made = await connectService({ publisher: wanted.publisher, brand: offer.brand, version: offer.version, grant: offer.grant }, url, session, mutation.host);
        if (made.ok) {
          await mutation.finish();
          mutation = null;
          defaultsTried.delete(at);
          console.info(JSON.stringify({ tag: 'mosetta:telemetry', event: 'services.defaults.connected', host: url.host, brand: wanted.brand, version: offer.version, upgraded: Boolean(held), durationMs: Date.now() - started }));
          return;
        }
        const reason = (await made.text()).slice(0, 300);
        // Close a clean refusal so the project_io_operations row does not stay active forever.
        await mutation.finish().catch(() => undefined);
        mutation = null;
        console.warn(JSON.stringify({ tag: 'mosetta:telemetry', event: 'services.defaults.refused', host: url.host, brand: wanted.brand, status: made.status, durationMs: Date.now() - started, reason }));
      } catch (e) {
        if (mutation) {
          await mutation.finish().catch(() => undefined);
          mutation = null;
        }
        const message = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        console.warn(JSON.stringify({ tag: 'mosetta:telemetry', event: 'services.defaults.error', host: url.host, brand: wanted.brand, durationMs: Date.now() - started, error: message.slice(0, 300) }));
      }
    })();
    defaultsInFlight.set(at, work);
    try {
      await work;
    } finally {
      if (defaultsInFlight.get(at) === work) defaultsInFlight.delete(at);
    }
  }
}

/** the consumer's word to a publisher asking whether a connection request is truly this site's */
async function confirmProof(proof: string, url: URL, host: IServicesHost): Promise<Response> {
  if (!host.secret || !proof.startsWith(PROOF_PREFIX)) return refusal(404, 'NO_SUCH_PROOF');
  const payload = await verifyToken(proof.slice(PROOF_PREFIX.length), host.secret);
  const now = host.now?.() ?? new Date();
  if (!payload || payload.aud !== proofAudience(url.hostname) || typeof payload.exp !== 'number' || seconds(now) >= payload.exp) return refusal(404, 'NO_SUCH_PROOF');
  return json(200, { publisher: payload.publisher, brand: payload.brand, version: payload.version, grant: payload.grant, expiresAtMs: payload.exp * 1000 });
}

// ---- the publisher: connecting, ending ---------------------------------------------------------

const randomKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** another site asks to take one of this site's palettes as a service */
async function install(request: Request, url: URL, host: IServicesHost): Promise<Response> {
  const installations = host.installations;
  if (!installations || !host.runAction) return refusal(404, 'NO_SERVICES_HERE', 'this site offers no services');
  let body: { consumer?: unknown; brand?: unknown; version?: unknown; grant?: unknown; person?: unknown; proof?: unknown };
  try {
    body = await request.json() as typeof body;
  } catch {
    return refusal(400, 'BAD_REQUEST', 'a JSON body');
  }
  const grant = grantOf(body.grant);
  const person = personOf(body.person);
  if (typeof body.consumer !== 'string' || !ORIGIN_RE.test(body.consumer) || body.consumer === url.origin) return refusal(400, 'BAD_REQUEST', 'consumer: the connecting site\'s origin');
  if (typeof body.brand !== 'string' || !BRAND_RE.test(body.brand) || typeof body.version !== 'string' || !VERSION_RE.test(body.version) || !grant || typeof body.proof !== 'string') {
    return refusal(400, 'BAD_REQUEST', 'brand, version, grant and proof');
  }
  const asked: IAsked = { publisher: url.origin, brand: body.brand, version: body.version, grant };
  // the request is truly the consumer's: it says so itself, at its own address
  let confirmed: (Partial<IAsked> & { expiresAtMs?: number }) | null = null;
  try {
    const res = await host.fetch(`${body.consumer}${INSTALLATIONS_PATH}/${encodeURIComponent(body.proof)}`, { redirect: 'manual', headers: { accept: 'application/json' } });
    confirmed = res.ok ? await res.json() as Partial<IAsked> & { expiresAtMs?: number } : null;
  } catch {
    confirmed = null;
  }
  if (!confirmed || !sameAsked(asked, confirmed) || !Number.isSafeInteger(confirmed.expiresAtMs)
    || confirmed.expiresAtMs! <= (host.now?.() ?? new Date()).getTime()) return refusal(403, 'NOT_CONFIRMED', 'the connecting site did not confirm the request');
  if (!host.technical) return refusal(501, 'TECHNICAL_IO_UNAVAILABLE');
  const admitted = await host.technical.incoming({ consumer: body.consumer, ...asked, proof: body.proof, expiresAtMs: confirmed.expiresAtMs! });
  try {
  // This one-use primary claim precedes code execution and remains pending until local settlement.
    const decided = await host.runAction(new Request(`${url.origin}${serverActionRoute(fullServerTileId({ namespace: asked.brand, name: SERVICE_TILE, version: asked.version }), INSTALL_ACTION)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [IDENTITY_HEADER]: JSON.stringify({ via: 'service-install', site: body.consumer }),
        [SITE_HEADER]: encodeSite({ origin: body.consumer }),
      },
      body: JSON.stringify({ consumer: body.consumer, version: asked.version, grant, ...(person ? { person } : {}) }),
    }));
    if (decided.status === 404) {
      await decided.body?.cancel();
      await admitted.refuse();
      return refusal(404, 'SERVICE_NOT_OFFERED', `${asked.brand}@${asked.version} is not offered as a service here`);
    }
    const verdict = await decided.json().catch(() => null) as { ok?: unknown; message?: unknown } | null;
    if (!decided.ok || verdict?.ok !== true) {
      if (decided.ok || decided.status >= 400 && decided.status < 500) await admitted.refuse();
      else await admitted.uncertain();
      return refusal(403, 'INSTALL_REFUSED', typeof verdict?.message === 'string' ? verdict.message.slice(0, 300) : 'the publisher does not serve this site');
    }
    const id = `ins_${crypto.randomUUID().replace(/-/g, '')}`;
    const key = `${INSTALLATION_KEY_PREFIX}${id}.${randomKey()}`;
    await admitted.create({
      id, keyHash: await hashOf(key), consumer: body.consumer, brand: asked.brand, version: asked.version, grant, person,
      status: 'active', createdAt: (host.now?.() ?? new Date()).toISOString(),
    });
    return json(200, { installation: id, key });
  } catch (error) {
    await admitted.uncertain(); throw error;
  }
}

/** the publisher's and the consumer's doors of the handshake */
export async function handleInstallations(request: Request, host: IServicesHost): Promise<Response> {
  const url = new URL(request.url);
  const tail = url.pathname.slice(INSTALLATIONS_PATH.length);
  if (request.method === 'GET' && tail.startsWith('/')) return confirmProof(decodeURIComponent(tail.slice(1)), url, host);
  if (tail) return refusal(404, 'NOT_FOUND');
  if (request.method === 'POST') return install(request, url, host);
  // the consumer asks how its connection stands here
  if (request.method === 'GET') {
    const key = keyOfRequest(request);
    const found = key && host.installations ? await installationOf(key, host.installations) : null;
    if (!found) return refusal(401, 'NOT_AN_INSTALLATION');
    return json(200, { installation: found.id, brand: found.brand, version: found.version, status: found.status });
  }
  if (request.method === 'DELETE') {
    const key = keyOfRequest(request);
    const found = key && host.installations ? await installationOf(key, host.installations) : null;
    if (!found) return refusal(401, 'NOT_AN_INSTALLATION');
    if (found.status === 'active') {
      if (!host.technical) return refusal(501, 'TECHNICAL_IO_UNAVAILABLE');
      await host.technical.remove(found);
    }
    return json(200, { ok: true });
  }
  return refusal(405, 'METHOD');
}

// ---- a call: the consumer sends it on, the publisher takes it in --------------------------------

/**
 * The block a call of a service's action comes from, as this site's runner reads it off this site's
 * page (SERVICE_CALL_HEADER: the block alone, nothing run) — the word to send on, or null: the call
 * comes from no page, the node is not the palette's, or the runner could not say.
 */
export async function serviceBlockOf(request: Request, ask: (probe: Request) => Promise<Response>): Promise<string | null> {
  if (!request.headers.has(BLOCK_ORIGIN_HEADER)) return null;
  const headers = new Headers(request.headers);
  headers.delete(BLOCK_GIVEN_HEADER);
  headers.delete('content-length');
  headers.set(SERVICE_CALL_HEADER, '1');
  try {
    const answer = await ask(new Request(request.url, { method: 'POST', headers }));
    await answer.body?.cancel();
    return answer.headers.has(SERVICE_CALL_HEADER) ? answer.headers.get(BLOCK_HEADER) : null;
  } catch (e) {
    console.warn('services: the calling block was not read', e);
    return null;
  }
}

/** Human invocation uses only the trusted private bridge, never headers or a minted code key. */
export async function forwardToService(request: Request, connection: IServiceConnection, host: IServicesHost, block: string | null = null): Promise<Response> {
  const action = actionOfPath(new URL(request.url).pathname);
  if (!action || action.brand !== connection.brand) return refusal(403, 'NOT_THIS_PALETTE');
  if (!host.invocation) return refusal(501, 'PRIVATE_SERVICE_UNAVAILABLE', 'Human service calls require a trusted same-installation bridge.');
  const answer = await host.invocation.invoke(request, { brand: connection.brand, installation: connection.installation,
    publisher: connection.publisher, block: block && block.length <= SERVICE_BLOCK_MAX ? block : null });
  const back = new Response(answer.body, answer);
  back.headers.delete('set-cookie');
  return back;
}

/** the site's list of actions as a service may see it: the modules its grant names */
export async function grantedListing(response: Response, grant: readonly string[]): Promise<Response> {
  if (!response.ok) return response;
  const listed = await response.json().catch(() => null) as { modules?: { module?: unknown }[] } | null;
  const modules = (listed?.modules ?? []).filter((entry) => {
    const match = typeof entry.module === 'string' ? /^_ns_([a-z0-9-]+)_t_server_n_([A-Za-z0-9]+)_v_/.exec(entry.module) : null;
    return match ? grantAllows(grant, match[1], match[2]) : false;
  });
  return json(200, { ...listed, modules });
}
