import { parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlCatalogueRecovery, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import { codeProviderGeneration } from './codeIo';
import { catalogueReceiptKey, persistReceipt } from './catalogueReceipt';
import type { ICodeIoRuntime } from './codeIoProtocol';
import type { IRootCodeIoConfig } from './codeIoRuntime';

type TSide = 'public' | 'private';
type TPlan = Readonly<Record<TSide, { readonly before: string | null; readonly body: string }>> & { readonly buildHash?: string };
const SIDES = ['public', 'private'] as const;
const hash = (value: string): Promise<string> => ProjectCataloguePolicy.hash(value);
const normalizeEtag = (etag: string | null): string | null => (etag ? etag.replace(/^W\//, '') : null);

function decode(text: string): TPlan {
  const plan = JSON.parse(text) as TPlan;
  for (const side of SIDES) {
    const item = plan?.[side];
    if (!item || (item.before !== null && (typeof item.before !== 'string' || !item.before || item.before.length > 512))
      || typeof item.body !== 'string' || !parseStoreIndex(JSON.parse(item.body))) throw new IdentityError('INVALID_REQUEST');
  }
  return plan;
}

function store(provider: IStoreConnector, send: typeof fetch): StoreCapabilityCore {
  return new StoreCapabilityCore({ provider, mode: 'read-write' }, (input, init) => send(input, { ...init, redirect: 'manual' }));
}

async function changedBrands(provider: IStoreConnector, side: TPlan[TSide], send: typeof fetch): Promise<string[] | null> {
  const intended = parseStoreIndex(JSON.parse(side.body))!;
  const response = await store(provider, send).get(STORE_INDEX_KEY);
  if (response.status === 404 && side.before === null) return Object.keys(intended.palettes);
  if (!response.ok || normalizeEtag(response.headers.get('etag')) !== normalizeEtag(side.before)) return null;
  const previous = parseStoreIndex(await response.json());
  if (!previous) return null;
  return [...new Set([...Object.keys(previous.palettes), ...Object.keys(intended.palettes)])]
    .filter((name) => JSON.stringify(previous.palettes[name]) !== JSON.stringify(intended.palettes[name]));
}

/** Before either root index changes, persist the exact two intended byte strings on the private store. */
export async function prepareCataloguePlan(runtime: ICodeIoRuntime, text: string, send: typeof fetch): Promise<void> {
  const { catalogue, executor, operation, handle } = runtime.physical;
  if (runtime.operation !== 'release.push' || !handle || !catalogue) throw new IdentityError('FORBIDDEN');
  const plan = decode(text);
  const [digest, publicHash, privateHash] = await Promise.all([hash(text), hash(plan.public.body), hash(plan.private.body)]);
  const lease = await (await catalogue.pending() ? catalogue.confirm() : executor.confirm(operation));
  lease.checkpoint();
  const changes = operation.target.name.startsWith('palettes/') ? [] : await Promise.all(SIDES.map((side) => changedBrands(runtime[side], plan[side], send)));
  await persistReceipt(store(runtime.private, send), { id: operation.id, digest, text });
  lease.checkpoint();
  await catalogue.begin({ digest, public: publicHash, private: privateHash,
    before: { public: plan.public.before, private: plan.private.before },
    changedBrands: changes.every((one): one is string[] => one !== null) ? [...new Set(changes.flat())] : null });
}

async function observe(target: StoreCapabilityCore, desiredHash: string, previous: string | null): Promise<'complete' | 'pending' | 'conflict'> {
  const res = await target.get(STORE_INDEX_KEY);
  if (res.status === 404) return previous === null ? 'pending' : 'conflict';
  if (res.status !== 200) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await res.arrayBuffer()));
  if (Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === desiredHash) return 'complete';
  return previous !== null && normalizeEtag(res.headers.get('etag')) === normalizeEtag(previous) ? 'pending' : 'conflict';
}

type TConfig = Pick<IRootCodeIoConfig, 'database' | 'target'>;
type TJournalRow = NonNullable<Awaited<ReturnType<SqlCatalogueRecovery['read']>>>;
type TStores = Record<TSide, StoreCapabilityCore>;
const complete = (row: TJournalRow): boolean => row.state === 'completed' && row.operation_state === 'completed';
const canSettleLedger = (row: TJournalRow): boolean => row.state === 'completed' || !row.digest;

function catalogueResponse(id: string, state: string, status: number): Response {
  const result = state === 'confirmed_index_pair' || state === 'expired_pre_catalogue'
    ? { state: 'completed', evidence: state }
    : { state };
  return Response.json({ catalogueOperationId: id, ...result }, { status, headers: { 'cache-control': 'private, no-store' } });
}

async function recoveryStores(config: TConfig, row: TJournalRow, send: typeof fetch): Promise<TStores | null> {
  const source = await new SqlProjectResourceCatalogues(config.database).source(row.project_id);
  const target = config.target(source.project, row.target_name);
  if (source.project.ready !== true || source.sourceKey !== row.source_key || source.sourceGeneration !== row.source_generation + 1
    || !target || await codeProviderGeneration([target.public, target.private]) !== row.provider_generation) return null;
  return { public: store(target.public, send), private: store(target.private, send) };
}

export async function pendingBuildHash(config: TConfig, id: string, send: typeof fetch = fetch): Promise<string | null> {
  const journal = new SqlCatalogueRecovery(config.database);
  const row = await journal.read(id);
  if (!row?.digest) return null;
  await journal.check(id, row.digest);
  const stores = await recoveryStores(config, row, send);
  if (!stores) return null;
  const saved = await stores.private.get(catalogueReceiptKey(id, row.digest));
  if (!saved.ok) return null;
  const text = await saved.text();
  return await hash(text) === row.digest ? decode(text).buildHash ?? null : null;
}

/** Old publishers may confirm both index writes before sending their final acknowledgement. */
async function closeConfirmedIndexPair(config: TConfig, row: TJournalRow, context: {
  id: string; journal: SqlCatalogueRecovery; authorize: () => Promise<void>; send: typeof fetch;
}): Promise<Response> {
  const { id, journal, authorize, send } = context;
  const hashes = await journal.confirmedLegacyIndexes(id);
  if (!hashes) return catalogueResponse(id, 'original_plan_required', 409);
  const stores = await recoveryStores(config, row, send);
  if (!stores) return catalogueResponse(id, 'source_changed', 409);
  const observations = await Promise.all(SIDES.map((side) => observe(stores[side], hashes[side], null)));
  if (observations.some((state) => state !== 'complete')) return catalogueResponse(id, 'store_changed', 409);
  await authorize();
  if (await journal.settleConfirmedLegacyIndexes(id, hashes)) return catalogueResponse(id, 'confirmed_index_pair', 200);
  const latest = await journal.read(id);
  return latest && complete(latest) ? catalogueResponse(id, 'completed', 200) : catalogueResponse(id, 'journal_changed', 409);
}

async function repairIndexPair(stores: TStores, plan: TPlan, options: {
  hashes: Record<TSide, string>; check: () => Promise<void>; verify?: (stores: TStores, buildHash?: string) => Promise<boolean>;
}): Promise<boolean> {
  if (await options.verify?.(stores, plan.buildHash) === false) return false;
  const observed = await Promise.all(SIDES.map((side) => observe(stores[side], options.hashes[side], plan[side].before)));
  if (observed.includes('conflict')) return false;
  for (const [index, side] of SIDES.entries()) {
    if (observed[index] === 'complete') continue;
    await options.check();
    const item = plan[side];
    const matchEtag = normalizeEtag(item.before);
    const result = await stores[side].put(STORE_INDEX_KEY, item.body, {
      contentType: 'application/json', cacheControl: 'no-cache', ...(matchEtag === null ? { ifNoneMatch: '*' } : { ifMatch: matchEtag }),
    });
    if (!result.ok && result.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const final = await Promise.all(SIDES.map((side) => observe(stores[side], options.hashes[side], plan[side].before)));
  return final.every((state) => state === 'complete');
}

async function repairTraces(stores: TStores, outstanding: { trace_key: string; body_hash: string }[],
  options: { id: string; check: () => Promise<void> }): Promise<boolean> {
  for (const trace of outstanding) {
    if (!/^releases\/[A-Za-z0-9._-]+\.json$/.test(trace.trace_key)) return false;
    const original = await stores.private.get(catalogueReceiptKey(options.id, trace.body_hash));
    if (!original.ok) return false;
    const body = await original.text();
    if (await hash(body) !== trace.body_hash) return false;
    await options.check();
    const res = await stores.private.put(trace.trace_key, body, { contentType: 'application/json; charset=utf-8', ifNoneMatch: '*' });
    if (!res.ok && res.status !== 412) return false;
    const stored = await stores.private.get(trace.trace_key);
    if (!stored.ok || await hash(await stored.text()) !== trace.body_hash) return false;
  }
  return true;
}

async function reconcilePreCatalogueOperation(
  id: string,
  journal: SqlCatalogueRecovery,
  authorize: () => Promise<void>,
): Promise<Response> {
  const pre = await journal.readPreCatalogueOperation(id);
  if (!pre) return catalogueResponse(id, 'not_found', 404);
  if (pre.state === 'completed') return catalogueResponse(id, 'completed', 200);
  await authorize();
  const outcome = await journal.settleExpiredPreCatalogueOperation(id);
  if (outcome === 'completed') return catalogueResponse(id, 'expired_pre_catalogue', 200);
  if (outcome === 'active') return catalogueResponse(id, 'operation_active', 409);
  return catalogueResponse(id, 'not_found', 404);
}

/** Repeatable forward recovery: only a missing planned CAS is sent, and both store bodies are checked before SQL is unlocked. */
export async function reconcileCatalogue(config: TConfig, id: string,
  options: { authorize: () => Promise<void>; send?: typeof fetch; verify?: (stores: TStores, buildHash?: string) => Promise<boolean> }): Promise<Response> {
  const { authorize, send = fetch } = options;
  const json = (state: string, status: number) => catalogueResponse(id, state, status);
  if (!/^[\w-]{1,128}$/.test(id)) throw new IdentityError('INVALID_REQUEST');
  const journal = new SqlCatalogueRecovery(config.database);
  await authorize();
  const row = await journal.read(id);
  if (!row) return reconcilePreCatalogueOperation(id, journal, authorize);
  if (complete(row)) return json('completed', 200);
  if (canSettleLedger(row) && await journal.finishWithoutWrites(id)) return json('completed', 200);
  if (!row.digest) return closeConfirmedIndexPair(config, row, { id, journal, authorize, send });
  if (!row.public_hash || !row.private_hash) return json('original_plan_required', 409);
  const digest = row.digest;
  const check = async () => {
    await authorize();
    await journal.check(id, digest);
  };
  await check();
  const stores = await recoveryStores(config, row, send);
  if (!stores) return json('source_changed', 409);
  const saved = await stores.private.get(catalogueReceiptKey(id, digest));
  if (!saved.ok) return json('plan_unavailable', 409);
  const text = await saved.text();
  if (await hash(text) !== digest) return json('plan_changed', 409);
  const plan = decode(text);
  const hashes = { public: row.public_hash, private: row.private_hash };
  if (!await repairIndexPair(stores, plan, { hashes, check, verify: options.verify })) return json('store_changed', 409);
  if (!await repairTraces(stores, await journal.traces(id), { id, check })) return json('audit_trace_changed', 409);
  await authorize();
  await journal.settle(id, digest);
  return json('completed', 200);
}
