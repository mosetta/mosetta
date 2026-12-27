import { IdentityError } from '@mosetta/identity';
import { mutableCodeIo } from '../authorities/codeIo';
import type { TCodeIoOperation } from '../authorities/codeIo';
import { releasedMetadataOf, resolvePaletteLockFiles } from '../palettes/forgeProxy';
import type { IForgeProxyOptions } from '../palettes/forgeProxy';
import { forgeAnswerOf, forgeRequestOf, nextVersion, pushBodyOf, versionOf, withVersion } from '../palettes/paletteRelease';
import type { IForgeReport } from '../palettes/paletteRelease';
import { filesOf, readHead, readSnapshot, writeSnapshot } from '../palettes/paletteSources';
import { bodyOf, failResponse, intoTarget, inwardRequest, jsonResponse, normalizeEnsureOutcome, withLook } from './apiAuth';
import type { ICallerOf } from './apiAuth';
import { paletteTargetName } from './apiConfig';
import type { IApiHost, IPublishTarget } from './apiConfig';
import { parseSourcesWriteBody, runWithMutableSourceStore } from './apiSourcesStore';
import type { TWritableSourceStore } from './apiSourcesStore';

interface ISourceActionContext {
  readonly request: Request;
  readonly host: IApiHost;
  readonly target: IPublishTarget;
  readonly store: TWritableSourceStore;
  readonly caller: ICallerOf;
  readonly sharedForgeCache: IForgeProxyOptions['cache'];
}

export interface IHandleSourcesRouteOptions {
  readonly request: Request;
  readonly host: IApiHost;
  readonly brand: string;
  readonly what: string;
  readonly requestedProject?: string;
  readonly sharedForgeCache: IForgeProxyOptions['cache'];
}

interface IPreparedSourceSnapshot {
  readonly ok: true;
  readonly asked: Record<string, unknown>;
  readonly snapshot: number;
  readonly files: Record<string, string>;
  readonly released: readonly string[];
}

interface IBuiltSourceBundle {
  readonly ok: true;
  readonly prepared: IPreparedSourceSnapshot;
  readonly fullId: string;
  readonly version: string;
  readonly builtFiles: Record<string, string>;
  readonly report: IForgeReport;
  readonly lock: string | null;
  readonly artifacts: ReadonlyMap<string, Uint8Array>;
  readonly caller: ICallerOf;
  readonly paletteId?: string;
}

const stopped = (report: IForgeReport): Response => jsonResponse(422, {
  ok: false, refused: `the build stopped at ${report.stage ?? 'the build'}`, stage: report.stage ?? 'build', output: report.output ?? '', times: report.times ?? {},
});

const buildMetaOf = (report: IForgeReport): Record<string, unknown> => ({ ms: report.ms ?? null, times: report.times ?? {}, output: report.output ?? '' });

async function prepareSourceSnapshot(
  ctx: Pick<ISourceActionContext, 'request' | 'host' | 'target' | 'store'>,
  verb: string,
): Promise<IPreparedSourceSnapshot | { readonly ok: false; readonly response: Response }> {
  const brand = ctx.target.palette!;
  const asked = await bodyOf(ctx.request) ?? {};
  const head = await readHead(ctx.store, brand);
  if (!head) return { ok: false, response: failResponse(404, 'NO_SOURCES', `the palette ${brand} has no sources here — write some first`) };
  if (asked.snapshot !== undefined && asked.snapshot !== head.snapshot.n) {
    return { ok: false, response: failResponse(409, 'BASE_MOVED', `the sources are at ${head.snapshot.n} — ${verb} that one`) };
  }
  const files = await filesOf(ctx.store, head.snapshot);
  const released = ctx.host.releasedOf ? await ctx.host.releasedOf(ctx.target) : [];
  return { ok: true, asked, snapshot: head.snapshot.n, files, released };
}

async function writeSourcesSnapshot(ctx: ISourceActionContext, body: Record<string, unknown>): Promise<Response> {
  const brand = ctx.target.palette!;
  const write = body.write && typeof body.write === 'object' && !Array.isArray(body.write) ? body.write as Record<string, string> : {};
  const remove = Array.isArray(body.remove) ? body.remove.filter((p): p is string => typeof p === 'string') : [];
  const start = body.base === null && ctx.host.templateOf ? await ctx.host.templateOf(brand) : null;
  const written = await writeSnapshot(ctx.store, { base: body.base as number | null, write, remove, by: ctx.caller.user.id, ...(start ? { start } : {}) }, brand);
  if (!written.ok) {
    await ctx.store.abandon();
    return jsonResponse(written.code === 'BASE_MOVED' ? 409 : 400, {
      error: { code: written.code, message: written.message, ...(written.head !== undefined ? { head: written.head } : {}) },
    });
  }
  await ctx.store.finish();
  return jsonResponse(200, { snapshot: written.snapshot.n, base: written.snapshot.base, at: written.snapshot.at, files: Object.keys(written.snapshot.files) });
}

/** A palette's sources read, or written as a new snapshot. */
async function serveSources(ctx: ISourceActionContext, prevalidatedBody?: Record<string, unknown>): Promise<Response> {
  if (ctx.request.method === 'GET') {
    const requested = new URL(ctx.request.url).searchParams.get('snapshot');
    const n = Number(requested);
    if (requested !== null && (!/^[1-9]\d*$/.test(requested) || !Number.isSafeInteger(n))) {
      return failResponse(400, 'BAD_REQUEST', 'snapshot must be a positive revision number');
    }
    const snapshot = requested === null
      ? (await readHead(ctx.store, ctx.target.palette))?.snapshot
      : await readSnapshot(ctx.store, n, ctx.target.palette);
    if (snapshot) return jsonResponse(200, { snapshot: snapshot.n, base: snapshot.base, at: snapshot.at, by: snapshot.by, files: await filesOf(ctx.store, snapshot) });
    if (requested !== null) return failResponse(404, 'NO_SOURCES', `the palette has no source snapshot ${n}`);
    const template = ctx.host.templateOf ? await ctx.host.templateOf(ctx.target.palette!) : null;
    return jsonResponse(200, { snapshot: null, files: template ?? {} });
  }
  if (prevalidatedBody) return writeSourcesSnapshot(ctx, prevalidatedBody);
  const checked = await parseSourcesWriteBody(ctx.request);
  return checked.ok ? writeSourcesSnapshot(ctx, checked.body) : checked.response;
}

/** Checks the latest snapshot in the palette's build container without persisting artifacts. */
async function checkSources(ctx: ISourceActionContext): Promise<Response> {
  if (!ctx.host.build) return failResponse(501, 'NO_BUILDER', 'this API builds nothing');
  const prepared = await prepareSourceSnapshot(ctx, 'check');
  if (!prepared.ok) return prepared.response;
  const answer = await ctx.host.build(ctx.target.name, new Request('http://builder/build-sources', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: forgeRequestOf(prepared.files, prepared.released, { check: true }),
  }), 'code.edit');
  if (!answer.ok) return answer;
  const { report } = forgeAnswerOf(new Uint8Array(await answer.arrayBuffer()));
  if (!report.ok) return stopped(report);
  return jsonResponse(200, { ok: true, snapshot: prepared.snapshot, output: report.output ?? '', times: report.times ?? {}, ms: report.ms ?? null });
}

async function buildPreparedSources(
  ctx: ISourceActionContext,
  options: { readonly verb: string; readonly permission: 'code.edit' | 'code.release'; readonly draft: boolean },
): Promise<IBuiltSourceBundle | { readonly ok: false; readonly response: Response }> {
  const brand = ctx.target.palette!;
  if (!ctx.host.build) return { ok: false, response: failResponse(501, 'NO_BUILDER', 'this API builds nothing') };
  const prepared = await prepareSourceSnapshot(ctx, options.verb);
  if (!prepared.ok) return prepared;
  const fullId = await ctx.host.fullIdOf('code');
  if (!fullId) return { ok: false, response: failResponse(503, 'API_NOT_DEPLOYED', 'the API\'s code is not deployed here yet') };
  const version = nextVersion(brand, prepared.released, versionOf(prepared.files['package.json']) ?? '0.0.1');
  const builtFiles = { ...prepared.files, 'package.json': withVersion(prepared.files['package.json'] ?? '{}', version) };
  const req = new Request('http://builder/build-sources', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: forgeRequestOf(builtFiles, prepared.released),
  });
  const answer = options.draft
    ? await ctx.host.build(ctx.target.name, req, options.permission, ctx.target.project)
    : await ctx.host.build(ctx.target.name, req, options.permission);
  if (!answer.ok) return { ok: false, response: answer };
  const { report, lock, files: artifacts } = forgeAnswerOf(new Uint8Array(await answer.arrayBuffer()));
  if (!report.ok) return { ok: false, response: stopped(report) };
  const caller = await intoTarget(ctx.host, ctx.target, options.permission);
  const ensured = normalizeEnsureOutcome(await ctx.host.ensurePalette?.(brand, options.permission, {
    project: ctx.target.project,
    ...(options.draft ? { draft: true } : {}),
  }), brand);
  if (!ensured.ok) return { ok: false, response: failResponse(409, ensured.code, ensured.message) };
  return { ok: true, prepared, fullId, version, builtFiles, report, lock, artifacts, caller, paletteId: ensured.paletteId };
}

async function settleReleaseSnapshot(
  ctx: Pick<ISourceActionContext, 'host' | 'target'>,
  options: { readonly base: number; readonly settled: Record<string, string>; readonly caller: ICallerOf; readonly version: string },
): Promise<{ readonly ok: true; readonly snapshot: number } | { readonly ok: false; readonly response: Response }> {
  if (!Object.keys(options.settled).length) return { ok: true, snapshot: options.base };
  const settlement = await ctx.host.sourcesOf!(ctx.target, 'release.settle');
  return runWithMutableSourceStore(settlement, async (tracked) => {
    const written = await writeSnapshot(tracked, {
      base: options.base, write: options.settled,
      by: `${options.caller.user.via}:${options.caller.user.login}`.toLowerCase(), note: `release ${options.version}`,
    }, ctx.target.palette);
    if (!written.ok) return { ok: false as const, response: jsonResponse(409, { error: { code: written.code, message: written.message } }) };
    await tracked.finish();
    return { ok: true as const, snapshot: written.snapshot.n };
  });
}

/** Builds and publishes the latest snapshot of a palette's sources as the next release. */
async function releaseSources(ctx: ISourceActionContext): Promise<Response> {
  const built = await buildPreparedSources(ctx, { verb: 'release', permission: 'code.release', draft: false });
  if (!built.ok) return built.response;
  const settled: Record<string, string> = {};
  if (built.builtFiles['package.json'] !== built.prepared.files['package.json']) settled['package.json'] = built.builtFiles['package.json'];
  if (built.lock !== null && built.lock !== built.prepared.files['pnpm-lock.yaml']) settled['pnpm-lock.yaml'] = built.lock;
  const settledResult = await settleReleaseSnapshot(ctx, { base: built.prepared.snapshot, settled, caller: built.caller, version: built.version });
  if (!settledResult.ok) return settledResult.response;
  const push = new Request(new URL(`/v1/code/${ctx.target.name}/push`, ctx.request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: await pushBodyOf(built.artifacts, { snapshot: settledResult.snapshot, built: 'platform', dirty: false }),
  });
  const pushed = await ctx.host.run(await inwardRequest({ request: push, fullId: built.fullId, action: 'push', target: ctx.target, caller: built.caller }), { target: ctx.target, action: 'push' });
  const outcome = await pushed.json().catch(() => null) as Record<string, unknown> | null;
  return jsonResponse(pushed.status, { ...(outcome ?? { ok: false }), ...(built.paletteId ? { paletteId: built.paletteId } : {}), version: built.version, snapshot: settledResult.snapshot, build: buildMetaOf(built.report) });
}

function draftPushMetadata(asked: Record<string, unknown>, snapshot: number, login: string): Record<string, unknown> {
  const defaultChannel = `agent-${login.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'user'}`;
  const channel = typeof asked.channel === 'string' && asked.channel.trim() ? asked.channel.trim() : defaultChannel;
  const source = typeof asked.source === 'string' && asked.source.trim() ? asked.source.trim() : 'agent';
  return {
    snapshot, built: 'platform', dirty: false, channel, source, actor: login,
    ...(typeof asked.title === 'string' && asked.title.trim() ? { title: asked.title.trim() } : {}),
    ...(typeof asked.note === 'string' && asked.note ? { note: asked.note } : {}),
  };
}

/** Builds the latest snapshot of a palette's sources as a draft without moving source history. */
async function draftSources(ctx: ISourceActionContext): Promise<Response> {
  const built = await buildPreparedSources(ctx, { verb: 'build', permission: 'code.edit', draft: true });
  if (!built.ok) return built.response;
  const draft = new Request(new URL(`/v1/code/${ctx.target.name}/draft`, ctx.request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: await pushBodyOf(built.artifacts, draftPushMetadata(built.prepared.asked, built.prepared.snapshot, built.caller.user.login)),
  });
  const made = await ctx.host.run(await inwardRequest({ request: draft, fullId: built.fullId, action: 'draft', target: ctx.target, caller: built.caller }), { target: ctx.target, action: 'draft' });
  const lookRes = made.ok
    ? await withLook({ answer: made, host: ctx.host, brand: ctx.target.palette!, request: ctx.request, extra: built.paletteId ? { paletteId: built.paletteId } : {}, project: ctx.target.project })
    : made;
  const outcome = await lookRes.json().catch(() => null) as Record<string, unknown> | null;
  return jsonResponse(made.status, { ...(outcome ?? { ok: false }), version: built.version, snapshot: built.prepared.snapshot, build: buildMetaOf(built.report) });
}

/** Resolves `pnpm-lock.yaml` v9 via pure JS over abbreviated npm metadata without waking the build container. */
async function lockSources(ctx: ISourceActionContext): Promise<Response> {
  const prepared = await prepareSourceSnapshot(ctx, 'lock');
  if (!prepared.ok) return prepared.response;
  const resolved = await resolvePaletteLockFiles(prepared.files, { cache: ctx.sharedForgeCache, ...ctx.host.forge });
  if (!resolved.ok) {
    return resolved.fallback
      ? jsonResponse(200, { ok: false, fallback: true, reason: resolved.reason, snapshot: prepared.snapshot })
      : jsonResponse(422, { ok: false, fallback: false, error: resolved.error, snapshot: prepared.snapshot });
  }
  if (!resolved.changed) {
    return jsonResponse(200, { ok: true, changed: false, snapshot: prepared.snapshot, lockYaml: resolved.lockYaml });
  }
  const written = await writeSnapshot(ctx.store, {
    base: prepared.snapshot,
    write: { 'pnpm-lock.yaml': resolved.lockYaml },
    by: `${ctx.caller.user.via}:${ctx.caller.user.login}`.toLowerCase(),
    note: 'resolve lock',
  }, ctx.target.palette);
  if (!written.ok) {
    return jsonResponse(written.code === 'BASE_MOVED' ? 409 : 400, { error: { code: written.code, message: written.message } });
  }
  await ctx.store.finish();
  return jsonResponse(200, { ok: true, changed: true, snapshot: written.snapshot.n, lockYaml: resolved.lockYaml, packageCount: resolved.packageCount });
}

async function servePaletteReleased(host: IApiHost, target: IPublishTarget, brand: string): Promise<Response> {
  const released = host.releasedOf ? await host.releasedOf(target) : [];
  let currentVersion = '0.0.1';
  if (host.sourcesOf) {
    const readStore = await host.sourcesOf(target, 'sources.read');
    const head = await readHead(readStore, brand);
    if (head) currentVersion = versionOf((await filesOf(readStore, head.snapshot))['package.json']) ?? currentVersion;
  }
  const existingPalette = host.registry ? await host.registry.palette(brand) : null;
  return jsonResponse(200, {
    ...releasedMetadataOf(brand, released, nextVersion(brand, released, currentVersion)),
    ...(existingPalette ? { paletteId: existingPalette.id } : {}),
  });
}

function storeOperationOf(what: string, method: string): TCodeIoOperation {
  if (what === 'release') return 'release.sources';
  if ((what === 'sources' && method === 'POST') || what === 'lock') return 'sources.write';
  return 'sources.read';
}

export async function handleSourcesRoute(options: IHandleSourcesRouteOptions): Promise<Response> {
  const { request, host, brand, what, requestedProject, sharedForgeCache } = options;
  const target = host.paletteTarget ? await host.paletteTarget(brand, requestedProject) : null;
  if (!target) return failResponse(404, 'NO_SUCH_TARGET', `no project's palette is called ${brand} here`);
  if (target.palette !== brand || target.name !== paletteTargetName(brand)) throw new IdentityError('FORBIDDEN');
  const caller = await intoTarget(host, target, what === 'release' ? 'code.release' : 'code.edit');
  if (what === 'released') return servePaletteReleased(host, target, brand);
  if (!host.sourcesOf) return failResponse(501, 'NO_SOURCES_HERE', 'this API keeps no palette sources');
  let validatedBody: Record<string, unknown> | undefined;
  if (what === 'sources' && request.method === 'POST') {
    const checked = await parseSourcesWriteBody(request);
    if (!checked.ok) return checked.response;
    validatedBody = checked.body;
  }
  const operation = storeOperationOf(what, request.method);
  const store = await host.sourcesOf(target, operation);
  const dispatch = (activeStore: TWritableSourceStore): Promise<Response> => {
    const ctx: ISourceActionContext = { request, host, target, store: activeStore, caller, sharedForgeCache };
    if (what === 'sources') return serveSources(ctx, validatedBody);
    if (what === 'lock') return lockSources(ctx);
    if (what === 'draft') return draftSources(ctx);
    return what === 'check' ? checkSources(ctx) : releaseSources(ctx);
  };
  return mutableCodeIo(operation) ? runWithMutableSourceStore(store, dispatch) : dispatch(store);
}
