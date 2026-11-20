import { AccessPolicy, ProjectAccess, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { parseStoreConnectors, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { writeTar } from '@mosetta/tar';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import type { TCodeIoOperation } from '../authorities/codeIo';
import {
  createDefaultForgeCache,
  parseFrameworkBundleRoute,
  parseNpmTarballRoute,
  releasedMetadataOf,
  resolvePaletteLockFiles,
  serveForgeFrameworkBundle,
  serveForgeNpmTarball,
} from '../palettes/forgeProxy';
import type { IForgeProxyOptions } from '../palettes/forgeProxy';
import { forgeAnswerOf, forgeRequestOf, nextVersion, pushBodyOf, versionOf, withVersion } from '../palettes/paletteRelease';
import type { IForgeReport } from '../palettes/paletteRelease';
import { filesOf, readHead, writeSnapshot } from '../palettes/paletteSources';
import type { ISourceStore } from '../palettes/paletteSources';
import { ProjectPermissionsUnavailable } from '../permissions/projectPermissions';
import { apiCallerJson, apiIdentityFailure } from './apiAccess';
import type { IApiIdentity } from './apiAccess';

/** a store pair the API may publish into, and who may make it publish there */
export interface IPublishTarget {
  readonly name: string;
  /** the brand of the tile palette this target is; absent — one of the platform's own */
  readonly palette?: string;
  /** public-code and private-code, write keys included — granted to the API's actions by name `<target>:<store>` */
  readonly providers: readonly IStoreConnector[];
  /** a build from a tree with uncommitted changes is refused */
  readonly requireClean: boolean;
}

export class ApiConfigError extends Error {}

/** Log only known phases when protected publishing cannot reach its prerequisites. */
export async function codePublishPhase<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await run();
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'IDENTITY_UNAVAILABLE') {
      const stack = error.stack ?? '';
      const cause = /PublicAccessKeysCache|IdentityCallerProfiles|IdentityProfiles|CurrentProjectAccessCache|IdentityRpcTransport|MaterializedProjectAuthorization|FixedCredentialProjectAuthority|RootSourcePolicies|SqlProjectIo/.exec(stack)?.[0];
      console.warn('[mosetta] Code publish unavailable', { phase, cause: cause ?? 'UNKNOWN', elapsedMs: Date.now() - started });
    }
    throw error;
  }
}

const TARGET_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** the key of PUBLISH_TARGETS that is no target but the template of every tile palette's stores */
export const PALETTES_KEY = 'palettes';

/** what a tile palette's stores name where the brand goes */
const PALETTE_PLACEHOLDER = '{palette}';

/** a palette's target name — the address part after /v1/code/ or /v1/builds/ */
export const paletteTargetName = (brand: string): string => `${PALETTES_KEY}/${brand}`;

/** the two writable stores of a target, named for the actions as `<target>:<store>` */
function storePair(name: string, providers: readonly IStoreConnector[]): IStoreConnector[] {
  const pick = (store: 'public-code' | 'private-code') => {
    const found = providers.filter((p) => p.store === store && p.intent === 'read-write' && p.connector.transport === 's3');
    if (found.length !== 1) throw new ApiConfigError(`publish target "${name}": one writable s3 ${store} provider is needed, ${found.length} given`);
    return { ...found[0], name: `${name}:${store}` };
  };
  return [pick('public-code'), pick('private-code')];
}

/** every string of a template with the brand in place of `{palette}` */
function withBrand(value: unknown, brand: string): unknown {
  if (typeof value === 'string') return value.replaceAll(PALETTE_PLACEHOLDER, brand);
  if (Array.isArray(value)) return value.map((v) => withBrand(v, brand));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withBrand(v, brand)]));
  return value;
}

/**
 * The template of a tile palette's stores, from PUBLISH_TARGETS' `palettes` — `{ "providers":
 * [public-code, private-code] }` whose strings name `{palette}` — or null where it has none. Loud
 * when malformed, as a target is.
 */
export function parsePaletteTemplate(raw: string | undefined): readonly unknown[] | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null; // parsePublishTargets says so
  }
  const providers = (value as Record<string, { providers?: unknown } | undefined> | null)?.[PALETTES_KEY]?.providers;
  if (providers === undefined) return null;
  if (!Array.isArray(providers) || !JSON.stringify(providers).includes(PALETTE_PLACEHOLDER)) {
    throw new ApiConfigError(`PUBLISH_TARGETS.${PALETTES_KEY}: providers whose strings name ${PALETTE_PLACEHOLDER} are needed`);
  }
  storePair(paletteTargetName('probe'), parseStoreConnectors(withBrand(providers, 'probe')));
  return providers as unknown[];
}

/** A palette store pair. Authority belongs to the selected pass and actual project. */
export function paletteTarget(template: readonly unknown[], brand: string): IPublishTarget {
  const name = paletteTargetName(brand);
  return { name, palette: brand, providers: storePair(name, parseStoreConnectors(withBrand(template, brand))), requireClean: false };
}

/**
 * The publish targets from their secret — `{ "<name>": { "providers": [public-code, private-code],
 * "requireClean": true } }` — loud when one is malformed: an API that would publish somewhere
 * half-described must not start. Authority comes from the selected pass in the real target project.
 */
export function parsePublishTargets(raw: string | undefined): Map<string, IPublishTarget> {
  const targets = new Map<string, IPublishTarget>();
  if (!raw) return targets;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (e) {
    throw new ApiConfigError(`PUBLISH_TARGETS is not JSON: ${String((e as Error).message)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiConfigError('PUBLISH_TARGETS is not an object of targets');
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (name === PALETTES_KEY) continue;
    if (!TARGET_NAME_RE.test(name)) throw new ApiConfigError(`publish target "${name}": not a name (a-z, 0-9, -)`);
    const described = entry as { providers?: unknown; requireClean?: unknown } | null;
    const providers = storePair(name, parseStoreConnectors(described?.providers));
    targets.set(name, { name, providers, requireClean: described?.requireClean === true });
  }
  return targets;
}

const versionKey = (version: string): number[] => version.split('.').map((part) => Number.parseInt(part, 10) || 0);

function newer(a: string, b: string): boolean {
  const [x, y] = [versionKey(a), versionKey(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

const MODULES_TTL_MS = 30_000;

/**
 * The API's server modules at their latest — read from the API's own private catalog, kept for
 * half a minute: an API released by the operator answers at its newest version that much later.
 */
export class ApiModules {
  private kept: { at: number; latest: Map<string, string> } | null = null;

  constructor(private readonly registry: readonly IStoreConnector[], private readonly namespace: string, private readonly fetchImpl?: typeof fetch) {}

  async fullIdOf(module: string): Promise<string | null> {
    if (!this.kept || Date.now() - this.kept.at > MODULES_TTL_MS) {
      const handle = new StoreConnectors(this.registry, this.fetchImpl).pick('private-code', 'get');
      if (!handle) return null;
      const res = await handle.get('modules.json');
      if (!res.ok) return null;
      const entities = (await res.json()) as { id?: string; reference?: { namespace?: string; type?: string; name?: string; version?: string } }[];
      const latest = new Map<string, { id: string; version: string }>();
      for (const entity of Array.isArray(entities) ? entities : []) {
        const ref = entity.reference;
        if (!entity.id || ref?.namespace !== this.namespace || ref.type !== 'server' || !ref.name || !ref.version) continue;
        const held = latest.get(ref.name);
        if (!held || newer(ref.version, held.version)) latest.set(ref.name, { id: entity.id, version: ref.version });
      }
      this.kept = { at: Date.now(), latest: new Map([...latest].map(([name, held]) => [name, held.id])) };
    }
    return this.kept.latest.get(module) ?? null;
  }
}

/** what serving the API needs — the runner as a plain fetch, so the routing stands on its own */
export interface IApiHost {
  readonly identity: IApiIdentity;
  readonly registry: IProjectRegistry | null;
  readonly cabinetProjectId: string | null;
  /** configured operation checked on the cabinet project for operator targets and modules */
  readonly operatorPermission?: string | null;
  readonly targets: ReadonlyMap<string, IPublishTarget>;
  fullIdOf(module: string): Promise<string | null>;
  captureTarget(target: IPublishTarget, permission: 'code.edit' | 'code.release'): Promise<void>;
  /** `grants` — the stores this request's action alone is granted (a palette's); absent — the host's own */
  run(request: Request, code?: { readonly target: IPublishTarget; readonly action: 'plan' | 'push' | 'draft' | 'drafts' }): Promise<Response>;
  /** the tile palette `brand` as a target, or null where no project has that namespace; absent — no palettes here */
  paletteTarget?: ((brand: string) => Promise<IPublishTarget | null>) | null;
  /** the palette made and attached to its project's site — before a release goes into it */
  ensurePalette?: ((brand: string, permission: 'code.edit' | 'code.release') => Promise<boolean>) | null;
  /** where a palette's sources are kept (its private code store); absent — no sources here */
  sourcesOf?: ((target: IPublishTarget, operation: TCodeIoOperation) => Promise<ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> }>) | null;
  /** the files a new palette of `brand` starts with; null — none can be made now */
  templateOf?: ((brand: string) => Promise<Record<string, string> | null>) | null;
  /** a build in the named build container; absent — nothing is built here */
  build?: ((name: string, request: Request, permission: 'code.edit' | 'code.release') => Promise<Response>) | null;
  /** the ids the target's catalog already holds — what a build into it need not build again */
  releasedOf?: ((target: IPublishTarget) => Promise<readonly string[]>) | null;
  /**
   * A link to the palette's site with draft blocks — the rules `override` and the key
   * the site signs for them, asked of the site as `request`'s caller; null — none could be made
   */
  lookLink?: ((brand: string, override: string, request: Request) => Promise<string | null>) | null;
  /** Optional cache/registry/fetch overrides for browser forge npm proxy, framework bundle, and lock resolver. */
  readonly forge?: IForgeProxyOptions | null;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

const fail = (status: number, code: string, message: string, headers?: Record<string, string>): Response => json(status, { error: { code, message } }, headers);

// a target: one of the platform's, or a tile palette by its brand
const TARGET = '(palettes/[a-z0-9][a-z0-9-]{0,62}|[a-z][a-z0-9-]{0,31})';
const CODE_PATH_RE = new RegExp(`^/v1/code/${TARGET}/([A-Za-z][A-Za-z0-9]{0,63})$`);
const BUILD_PATH_RE = new RegExp(`^/v1/builds/${TARGET}$`);
const MODULE_PATH_RE = /^\/v1\/([a-z][a-z0-9-]{0,31})\/([A-Za-z][A-Za-z0-9]{0,63})$/;
const SOURCES_PATH_RE = /^\/v1\/palettes\/([a-z0-9][a-z0-9-]{0,62})\/(sources|check|release|draft|lock|released)$/;
const sharedForgeCache = createDefaultForgeCache();

/** the request as the API's action gets it: its own action address, the host's word on who and where */
async function inward(request: Request, fullId: string, action: string, _identity: { id: string; via: string; login: string }, target: IPublishTarget | null, tokenId: string, caller: IIdentityRequestCaller): Promise<Request> {
  const headers = new Headers(request.headers);
  headers.delete(PROJECT_ACCESS_HEADER);
  // the token proved who calls; the code behind never sees it, nor a cookie of this host — and the
  // two headers below are set here alone, whatever arrived under their names
  headers.delete('authorization');
  headers.delete('cookie');
  headers.delete(PUBLISH_TARGET_HEADER);
  headers.delete(DRAFT_ACCESS_HEADER);
  for (const word of [SITE_HEADER, SERVICE_CALL_HEADER, BLOCK_GIVEN_HEADER]) headers.delete(word);
  headers.set(IDENTITY_HEADER, apiCallerJson(caller));
  if (target) headers.set(PUBLISH_TARGET_HEADER, JSON.stringify({ name: target.name, requireClean: target.requireClean, tokenId, ...(target.palette ? { palette: target.palette } : {}) }));
  const url = new URL(`/api/server-action/${fullId}/${action}`, request.url);
  return ProjectAccess.withContext(new Request(url, { method: request.method, headers, body: await request.arrayBuffer() }),
    { projectId: caller.current.projectId, scopeIds: caller.current.scopeIds });
}

/** A palette's namespace and registration must agree on the same active project. */
export async function apiPaletteProject(registry: IProjectRegistry, brand: string): Promise<IProjectRecord | null> {
  const named = await registry.byNamespace(brand);
  const palette = await registry.palette(brand);
  if (!named || named.status !== 'active' || named.ready !== true || named.namespace !== brand) return null;
  if (palette && (palette.brand !== brand || palette.projectId !== named.id)) return null;
  const actual = await registry.byId(named.id);
  return actual && actual.status === 'active' && actual.ready === true && actual.namespace === brand ? actual : null;
}

async function operatorProject(host: IApiHost): Promise<IProjectRecord> {
  const project = host.registry && host.cabinetProjectId ? await host.registry.byId(host.cabinetProjectId) : null;
  if (!project || project.status !== 'active' || project.ready !== true) throw new IdentityError('FORBIDDEN');
  return project;
}

async function checked(host: IApiHost, project: IProjectRecord, operations: readonly string[]): Promise<ICallerOf> {
  const resolved = await host.identity.caller(project.id);
  const policy = new AccessPolicy(project.id, resolved.current.scopeIds);
  if (!operations.every((operation) => policy.can(resolved.current, operation, '*'))) throw new IdentityError('FORBIDDEN');
  return { user: resolved.person, tokenId: resolved.proof.tokenId, resolved };
}

function operatorPermissionOf(host: IApiHost): string {
  const permission = (host.operatorPermission ?? '').trim();
  if (!permission) throw new IdentityError('FORBIDDEN');
  return permission;
}

async function intoTarget(host: IApiHost, target: IPublishTarget, operation: 'code.edit' | 'code.release'): Promise<ICallerOf> {
  if (!target.palette) return checked(host, await operatorProject(host), [operatorPermissionOf(host), operation]);
  if (target.name !== paletteTargetName(target.palette) || !host.registry) throw new IdentityError('FORBIDDEN');
  const project = await apiPaletteProject(host.registry, target.palette);
  if (!project) throw new IdentityError('FORBIDDEN');
  return checked(host, project, [operation]);
}

/** the target an address names — a palette's asked of the registry — or null */
async function targetNamed(host: IApiHost, name: string): Promise<IPublishTarget | null> {
  const target = !name.startsWith(`${PALETTES_KEY}/`) ? host.targets.get(name) ?? null
    : host.paletteTarget ? await host.paletteTarget(name.slice(PALETTES_KEY.length + 1)) : null;
  return target?.name === name ? target : null;
}

interface ICallerOf {
  readonly user: { id: string; via: string; login: string };
  readonly tokenId: string;
  readonly resolved: IIdentityRequestCaller;
}

async function bodyOf(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await request.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** a palette's sources read, or written as a new snapshot */
async function serveSources(request: Request, host: IApiHost, target: IPublishTarget, store: ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> }, who: string): Promise<Response> {
  const brand = target.palette!;
  if (request.method === 'GET') {
    const head = await readHead(store);
    if (head) return json(200, { snapshot: head.snapshot.n, base: head.snapshot.base, at: head.snapshot.at, by: head.snapshot.by, files: await filesOf(store, head.snapshot) });
    const template = host.templateOf ? await host.templateOf(brand) : null;
    return json(200, { snapshot: null, files: template ?? {} });
  }
  const body = await bodyOf(request);
  if (!body || !(body.base === null || Number.isInteger(body.base))) return fail(400, 'BAD_REQUEST', 'JSON: {"base": <the snapshot read, null for none>, "write": {"<path>": "<text>"}, "remove": ["<path>"]}');
  const write = body.write && typeof body.write === 'object' && !Array.isArray(body.write) ? body.write as Record<string, string> : {};
  const remove = Array.isArray(body.remove) ? body.remove.filter((p): p is string => typeof p === 'string') : [];
  const start = body.base === null && host.templateOf ? await host.templateOf(brand) : null;
  const written = await writeSnapshot(store, { base: body.base as number | null, write, remove, by: who, ...(start ? { start } : {}) });
  if (!written.ok) {
    await store.abandon();
    return json(written.code === 'BASE_MOVED' ? 409 : 400, { error: { code: written.code, message: written.message, ...(written.head !== undefined ? { head: written.head } : {}) } });
  }
  await store.finish();
  return json(200, { snapshot: written.snapshot.n, base: written.snapshot.base, at: written.snapshot.at, files: Object.keys(written.snapshot.files) });
}

/** a build stopped: where, and what it said */
const stopped = (report: IForgeReport): Response => json(422, { ok: false, refused: `the build stopped at ${report.stage ?? 'the build'}`, stage: report.stage ?? 'build', output: report.output ?? '', times: report.times ?? {} });

/**
 * The last snapshot of a palette's sources CHECKED: built in its build container as a release would
 * build it — its lock installed, its types checked — and nothing kept: no files, no version, no
 * trace. The answer is whether it builds, and where and why it stopped.
 */
async function checkSources(request: Request, host: IApiHost, target: IPublishTarget, store: ISourceStore): Promise<Response> {
  const brand = target.palette!;
  if (!host.build) return fail(501, 'NO_BUILDER', 'this API builds nothing');
  const asked = await bodyOf(request) ?? {};
  const head = await readHead(store);
  if (!head) return fail(404, 'NO_SOURCES', `the palette ${brand} has no sources here — write some first`);
  if (asked.snapshot !== undefined && asked.snapshot !== head.snapshot.n) return fail(409, 'BASE_MOVED', `the sources are at ${head.snapshot.n} — check that one`);
  const files = await filesOf(store, head.snapshot);
  const released = host.releasedOf ? await host.releasedOf(target) : [];
  const answer = await host.build(target.name, new Request('http://builder/build-sources', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: forgeRequestOf(files, released, { check: true }),
  }), 'code.edit');
  if (!answer.ok) return answer;
  const { report } = forgeAnswerOf(new Uint8Array(await answer.arrayBuffer()));
  if (!report.ok) return stopped(report);
  return json(200, { ok: true, snapshot: head.snapshot.n, output: report.output ?? '', times: report.times ?? {}, ms: report.ms ?? null });
}

/**
 * The last snapshot of a palette's sources released: built in the palette's build container as the
 * next patch (its lock installed, its types checked), the version and the lock the build settled
 * on kept as a snapshot of their own, and the build pushed into the palette the way `mosetta push`
 * pushes — the release rules, the trace. A build that fails is the answer: nothing is released.
 */
async function releaseSources(request: Request, host: IApiHost, target: IPublishTarget, store: ISourceStore, caller: ICallerOf): Promise<Response> {
  const brand = target.palette!;
  if (!host.build) return fail(501, 'NO_BUILDER', 'this API builds nothing');
  const asked = await bodyOf(request) ?? {};
  const head = await readHead(store);
  if (!head) return fail(404, 'NO_SOURCES', `the palette ${brand} has no sources here — write some first`);
  if (asked.snapshot !== undefined && asked.snapshot !== head.snapshot.n) return fail(409, 'BASE_MOVED', `the sources are at ${head.snapshot.n} — release that one`);
  const fullId = await host.fullIdOf('code');
  if (!fullId) return fail(503, 'API_NOT_DEPLOYED', 'the API\'s code is not deployed here yet');
  const files = await filesOf(store, head.snapshot);
  const released = host.releasedOf ? await host.releasedOf(target) : [];
  const version = nextVersion(brand, released, versionOf(files['package.json']) ?? '0.0.1');
  const built = { ...files, 'package.json': withVersion(files['package.json'] ?? '{}', version) };
  const answer = await host.build(target.name, new Request('http://builder/build-sources', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: forgeRequestOf(built, released),
  }), 'code.release');
  if (!answer.ok) return answer;
  const { report, lock, files: artifacts } = forgeAnswerOf(new Uint8Array(await answer.arrayBuffer()));
  if (!report.ok) return stopped(report);
  caller = await intoTarget(host, target, 'code.release');
  // what the release settled on — its version, the lock its install wrote — is a snapshot of its own
  const settled: Record<string, string> = {};
  if (built['package.json'] !== files['package.json']) settled['package.json'] = built['package.json'];
  if (lock !== null && lock !== files['pnpm-lock.yaml']) settled['pnpm-lock.yaml'] = lock;
  let snapshot = head.snapshot.n;
  if (Object.keys(settled).length) {
    const settlement = await host.sourcesOf!(target, 'release.settle');
    const written = await writeSnapshot(settlement, { base: head.snapshot.n, write: settled, by: `${caller.user.via}:${caller.user.login}`.toLowerCase(), note: `release ${version}` });
    if (!written.ok) {
      await settlement.abandon();
      return json(409, { error: { code: written.code, message: written.message } });
    }
    await settlement.finish();
    snapshot = written.snapshot.n;
  }
  if (!(await host.ensurePalette?.(brand, 'code.release'))) return fail(409, 'NO_SUCH_PALETTE', `the palette ${brand} could not be made`);
  const push = new Request(new URL(`/v1/code/${target.name}/push`, request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: await pushBodyOf(artifacts, { snapshot, built: 'platform', dirty: false }),
  });
  const pushed = await host.run(await inward(push, fullId, 'push', caller.user, target, caller.tokenId, caller.resolved), { target, action: 'push' });
  const outcome = await pushed.json().catch(() => null) as Record<string, unknown> | null;
  return json(pushed.status, { ...(outcome ?? { ok: false }), version, snapshot, build: { ms: report.ms ?? null, times: report.times ?? {}, output: report.output ?? '' } });
}

/** a draft's answer with the link to look at the site with every block of it — a link of its own key */
async function withLook(answer: Response, host: IApiHost, brand: string, request: Request): Promise<Response> {
  const body = await answer.json().catch(() => null) as { draft?: { n?: unknown } } & Record<string, unknown> | null;
  const n = body?.draft?.n;
  const look = typeof n === 'number' && host.lookLink ? await host.lookLink(brand, `${brand}:${n}`, request).catch(() => null) : null;
  return json(answer.status, { ...(body ?? {}), ...(look ? { look } : {}) });
}

/**
 * The last snapshot of a palette's sources built as a DRAFT: built as the next release
 * would be — its lock installed, its types checked, at the version that release will take — and put
 * into the palette's pool of drafts, not its catalogs. Nothing of the sources moves (the version
 * goes into the build only). The answer names the draft and its blocks.
 */
async function draftSources(request: Request, host: IApiHost, target: IPublishTarget, store: ISourceStore, caller: ICallerOf): Promise<Response> {
  const brand = target.palette!;
  if (!host.build) return fail(501, 'NO_BUILDER', 'this API builds nothing');
  const asked = await bodyOf(request) ?? {};
  const head = await readHead(store);
  if (!head) return fail(404, 'NO_SOURCES', `the palette ${brand} has no sources here — write some first`);
  if (asked.snapshot !== undefined && asked.snapshot !== head.snapshot.n) return fail(409, 'BASE_MOVED', `the sources are at ${head.snapshot.n} — build that one`);
  const fullId = await host.fullIdOf('code');
  if (!fullId) return fail(503, 'API_NOT_DEPLOYED', 'the API\'s code is not deployed here yet');
  const files = await filesOf(store, head.snapshot);
  const released = host.releasedOf ? await host.releasedOf(target) : [];
  const version = nextVersion(brand, released, versionOf(files['package.json']) ?? '0.0.1');
  const built = { ...files, 'package.json': withVersion(files['package.json'] ?? '{}', version) };
  const answer = await host.build(target.name, new Request('http://builder/build-sources', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: forgeRequestOf(built, released),
  }), 'code.edit');
  if (!answer.ok) return answer;
  const { report, files: artifacts } = forgeAnswerOf(new Uint8Array(await answer.arrayBuffer()));
  if (!report.ok) return stopped(report);
  caller = await intoTarget(host, target, 'code.edit');
  if (!(await host.ensurePalette?.(brand, 'code.edit'))) return fail(409, 'NO_SUCH_PALETTE', `the palette ${brand} could not be made`);
  const draft = new Request(new URL(`/v1/code/${target.name}/draft`, request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: await pushBodyOf(artifacts, { snapshot: head.snapshot.n, built: 'platform', dirty: false, ...(typeof asked.note === 'string' && asked.note ? { note: asked.note } : {}) }),
  });
  const made = await host.run(await inward(draft, fullId, 'draft', caller.user, target, caller.tokenId, caller.resolved), { target, action: 'draft' });
  const outcome = await (made.ok ? await withLook(made, host, brand, request) : made).json().catch(() => null) as Record<string, unknown> | null;
  return json(made.status, { ...(outcome ?? { ok: false }), version, snapshot: head.snapshot.n, build: { ms: report.ms ?? null, times: report.times ?? {}, output: report.output ?? '' } });
}

/** Resolves `pnpm-lock.yaml` v9 via pure JS over abbreviated npm metadata without waking the build container. */
async function lockSources(
  request: Request,
  host: IApiHost,
  target: IPublishTarget,
  store: ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> },
  caller: ICallerOf,
): Promise<Response> {
  const brand = target.palette!;
  const asked = await bodyOf(request) ?? {};
  const head = await readHead(store);
  if (!head) {
    await store.abandon();
    return fail(404, 'NO_SOURCES', `the palette ${brand} has no sources here — write some first`);
  }
  if (asked.snapshot !== undefined && asked.snapshot !== head.snapshot.n) {
    await store.abandon();
    return fail(409, 'BASE_MOVED', `the sources are at ${head.snapshot.n} — lock that one`);
  }
  const files = await filesOf(store, head.snapshot);
  const resolved = await resolvePaletteLockFiles(files, { cache: sharedForgeCache, ...host.forge });
  if (!resolved.ok) {
    await store.abandon();
    if (resolved.fallback) return json(200, { ok: false, fallback: true, reason: resolved.reason, snapshot: head.snapshot.n });
    return json(422, { ok: false, fallback: false, error: resolved.error, snapshot: head.snapshot.n });
  }
  if (!resolved.changed) {
    await store.abandon();
    return json(200, { ok: true, changed: false, snapshot: head.snapshot.n, lockYaml: resolved.lockYaml });
  }
  const written = await writeSnapshot(store, {
    base: head.snapshot.n,
    write: { 'pnpm-lock.yaml': resolved.lockYaml },
    by: `${caller.user.via}:${caller.user.login}`.toLowerCase(),
    note: 'resolve lock',
  });
  if (!written.ok) {
    await store.abandon();
    return json(written.code === 'BASE_MOVED' ? 409 : 400, { error: { code: written.code, message: written.message } });
  }
  await store.finish();
  return json(200, {
    ok: true,
    changed: true,
    snapshot: written.snapshot.n,
    lockYaml: resolved.lockYaml,
    packageCount: resolved.packageCount,
  });
}

async function serveAvailableApi(request: Request, host: IApiHost, _now: Date): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' && request.method === 'GET') {
    return json(200, {
      service: 'mosetta API',
      publish: 'POST /v1/code/<target>/<plan|push> with Authorization: Bearer <access pass>',
      mcp: 'POST /mcp (Model Context Protocol, Streamable HTTP) with Authorization: Bearer <access pass>',
    });
  }
  const forgeNpm = parseNpmTarballRoute(url.pathname);
  const forgeFramework = forgeNpm ? null : parseFrameworkBundleRoute(url.pathname);
  if (forgeNpm || forgeFramework) {
    if (request.method !== 'GET') return fail(405, 'METHOD', 'GET only');
    await host.identity.person();
    const forgeOpts: IForgeProxyOptions = { cache: sharedForgeCache, ...host.forge };
    return forgeNpm
      ? serveForgeNpmTarball(url.pathname, forgeOpts)
      : serveForgeFrameworkBundle(url.pathname, forgeOpts);
  }
  const sources = SOURCES_PATH_RE.exec(url.pathname);
  const code = sources ? null : CODE_PATH_RE.exec(url.pathname);
  const builds = code || sources ? null : BUILD_PATH_RE.exec(url.pathname);
  const other = code || builds || sources ? null : MODULE_PATH_RE.exec(url.pathname);
  if (!code && !builds && !other && !sources) return fail(404, 'NOT_HERE', 'no such address on the API');
  const readsSources = (sources?.[2] === 'sources' || sources?.[2] === 'released') && request.method === 'GET';
  if (request.method !== 'POST' && !readsSources) return fail(405, 'METHOD', sources?.[2] === 'sources' ? 'GET or POST' : sources?.[2] === 'released' ? 'GET only' : 'POST only');

  // Validate the original bearer before looking up any protected target or reading its stores.
  if (code) await codePublishPhase('VERIFY_PERSON', () => host.identity.person());
  else await host.identity.person();

  if (sources) {
    const [, brand, what] = sources;
    const target = host.paletteTarget ? await host.paletteTarget(brand) : null;
    if (!target) return fail(404, 'NO_SUCH_TARGET', `no project's palette is called ${brand} here`);
    if (target.palette !== brand || target.name !== paletteTargetName(brand)) throw new IdentityError('FORBIDDEN');
    const identity = await intoTarget(host, target, what === 'release' ? 'code.release' : 'code.edit');
    if (what === 'released') {
      const released = host.releasedOf ? await host.releasedOf(target) : [];
      let currentVersion = '0.0.1';
      if (host.sourcesOf) {
        const readStore = await host.sourcesOf(target, 'sources.read');
        const head = await readHead(readStore);
        if (head) {
          const files = await filesOf(readStore, head.snapshot);
          currentVersion = versionOf(files['package.json']) ?? currentVersion;
        }
        await readStore.abandon();
      }
      return json(200, releasedMetadataOf(brand, released, nextVersion(brand, released, currentVersion)));
    }
    if (!host.sourcesOf) return fail(501, 'NO_SOURCES_HERE', 'this API keeps no palette sources');
    const storeOp = what === 'release'
      ? 'release.sources'
      : (what === 'sources' && request.method === 'POST') || what === 'lock'
        ? 'sources.write'
        : 'sources.read';
    const store = await host.sourcesOf(target, storeOp);
    if (what === 'sources') return serveSources(request, host, target, store, identity.user.id);
    if (what === 'lock') return lockSources(request, host, target, store, identity);
    if (what === 'draft') return draftSources(request, host, target, store, identity);
    return what === 'check' ? checkSources(request, host, target, store) : releaseSources(request, host, target, store, identity);
  }

  if (code) {
    const [, targetName, action] = code;
    const target = await codePublishPhase('RESOLVE_TARGET', () => targetNamed(host, targetName));
    if (!target) return fail(404, 'NO_SUCH_TARGET', `nothing is published as "${targetName}" here`);
    if (!['plan', 'push', 'draft', 'drafts'].includes(action)) return fail(404, 'NO_SUCH_ACTION', 'no such code action');
    const permission = action === 'push' || action === 'plan' ? 'code.release' : 'code.edit';
    const identity = await codePublishPhase('AUTHORIZE_TARGET', () => intoTarget(host, target, permission));
    await codePublishPhase('CAPTURE_TARGET', () => host.captureTarget(target, permission));
    const fullId = await host.fullIdOf('code');
    if (!fullId) return fail(503, 'API_NOT_DEPLOYED', 'the API\'s code is not deployed here yet');
    // a palette is made on its first release (or draft): its site takes tiles from it from then on
    if (target.palette && (action === 'push' || action === 'draft') && !(await codePublishPhase('ENSURE_PALETTE', async () => host.ensurePalette?.(target.palette!, permission)))) {
      return fail(409, 'NO_SUCH_PALETTE', `the palette ${target.palette} could not be made`);
    }
    const answered = await host.run(await inward(request, fullId, action, identity.user, target, identity.tokenId, identity.resolved), { target, action: action as 'plan' | 'push' | 'draft' | 'drafts' });
    if (action !== 'draft' || !target.palette || !answered.ok) return answered;
    return withLook(answered, host, target.palette, request);
  }

  if (builds) {
    const [, targetName] = builds;
    const target = await targetNamed(host, targetName);
    if (!target) return fail(404, 'NO_SUCH_TARGET', `nothing is published as "${targetName}" here`);
    await intoTarget(host, target, 'code.edit');
    await host.captureTarget(target, 'code.edit');
    if (!host.build) return fail(501, 'NO_BUILDER', 'this API builds nothing');
    // the archive goes on as it came — no token, no cookie: the container has no business with
    // either — beside the ids the target already holds, which are not built again
    const released = host.releasedOf ? await host.releasedOf(target) : [];
    const body = writeTar([
      { name: 'archive.tar', data: new Uint8Array(await request.arrayBuffer()) },
      { name: 'released.json', data: new TextEncoder().encode(JSON.stringify(released)) },
    ]);
    return host.build(target.name, new Request('http://builder/build', {
      method: 'POST',
      headers: { 'content-type': 'application/x-tar' },
      body,
    }), 'code.edit');
  }

  // Operator authority belongs to the configured cabinet project, not a role-name expansion.
  const [, module, action] = other!;
  const identity = await checked(host, await operatorProject(host), [operatorPermissionOf(host)]);
  const fullId = await host.fullIdOf(module);
  if (!fullId) return fail(404, 'NO_SUCH_MODULE', `the API has no "${module}" here`);
  return host.run(await inward(request, fullId, action, identity.user, null, identity.tokenId, identity.resolved));
}

export async function serveApi(request: Request, host: IApiHost, now = new Date()): Promise<Response> {
  try {
    const response = await serveAvailableApi(request, host, now);
    const headers = new Headers(response.headers);
    if (!headers.get('cache-control')?.includes('immutable')) headers.set('cache-control', 'private, no-store');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    const identityFailure = apiIdentityFailure(error, request);
    if (identityFailure) return identityFailure;
    if (error instanceof ProjectPermissionsUnavailable) return error.response();
    throw error;
  }
}
