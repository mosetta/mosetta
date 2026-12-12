// Shared behavior scenarios for useServerAction, bundled TWICE by the tests: once against
// react (hookClient.mjs), once with react aliased to preact/compat (hookPreact.mjs) — the dual-runtime
// contract is not a claim, it's a matrix. Runs inside jsdom; a FAKE executor (DI-substituted) gives the
// test full control over response timing.
import { nodeStatesOf, ProvideNode } from '@mosetta/react/internal';
import type { INodePointer } from '@mosetta/react/internal';
import { formatTileId } from '@mosetta/core/internal';
import { ProvideDi } from '@mosetta/react/internal';
import { ServerActionCallError, useServerAction, useServerActionCall } from '@mosetta/react/server-action';
import { Suspense, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { DiContainer } from '@mosetta/di';
import {
  EServerActionStart,
  IExecuteServerActionOptions,
  IServerActionResult,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionToken,
} from '@mosetta/server-action/core';
import { SERVER_DATA_MANAGER, ServerDataManager } from '@mosetta/server-action/client';
import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';
import { DefaultPageManager, PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import type { IBlueprint } from '@mosetta/core';

// ---- fake transport: every call is recorded and resolved manually by the scenario ----
// Abort semantics under test control: the fake only MARKS the signal (like a server that keeps
// computing after the socket died) — the scenario then either resolves the zombie (pinning the
// generation discard) or rejects it like real fetch would (pinning the manager's swallow).
interface IPendingCall {
  hash: string;
  signal?: AbortSignal;
  resolve: (r: IServerActionResult) => void;
  reject: (e: unknown) => void;
}

export class FakeExecutor {
  readonly calls: Array<{ fullId: string; actionName: string; input: unknown; signal?: AbortSignal; origin?: string | null }> = [];

  private readonly pending: IPendingCall[] = [];

  executeServerAction = <TOutput,>(options: IExecuteServerActionOptions): Promise<IServerActionResult<TOutput>> => {
    this.calls.push({
      fullId: options.request.fullId,
      actionName: options.request.actionName,
      input: options.request.input,
      signal: options.signal,
      origin: options.request.origin,
    });
    return new Promise((resolve, reject) => {
      this.pending.push({
        hash: options.requestHash,
        signal: options.signal,
        resolve: resolve as (r: IServerActionResult) => void,
        reject,
      });
    });
  };

  countFor(match: string): number {
    return this.calls.filter((c) => `${c.actionName}#${JSON.stringify(c.input)}`.includes(match)).length;
  }

  abortedFor(hashMatch: string): number {
    return this.pending.filter((p) => p.hash.includes(hashMatch) && p.signal?.aborted).length;
  }

  private take(hashMatch: string, aborted: boolean): IPendingCall {
    const i = this.pending.findIndex((p) => p.hash.includes(hashMatch) && !!p.signal?.aborted === aborted);
    if (i < 0) throw new Error(`no ${aborted ? 'aborted' : 'live'} pending request matching "${hashMatch}"`);
    return this.pending.splice(i, 1)[0];
  }

  resolve(hashMatch: string, result: Omit<IServerActionResult, 'requestHash'>): void {
    const p = this.take(hashMatch, false);
    p.resolve({ requestHash: p.hash, ...result });
  }

  /** the zombie landing: an ABORTED request whose response arrives anyway */
  resolveAborted(hashMatch: string, result: Omit<IServerActionResult, 'requestHash'>): void {
    const p = this.take(hashMatch, true);
    p.resolve({ requestHash: p.hash, ...result });
  }

  /** what real fetch does on abort */
  rejectAborted(hashMatch: string): void {
    const p = this.take(hashMatch, true);
    p.reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  }
}

// ---- tokens under test ----
const echoToken = new ServerActionToken<{ q: string }, { a: string }>({
  actionName: 'echo',
  serverModuleName: 'srv',
  tags: ['echo'],
});
const bumpToken = new ServerActionToken<{ v: number }, { done: boolean }>({
  actionName: 'bump',
  serverModuleName: 'srv',
  invalidates: ['echo'],
});

const blockEchoToken = new ServerActionToken<{ q: string }, { a: string }>({
  actionName: 'blockEcho',
  serverModuleName: 'srv',
  tags: ['blockEcho'],
  blockContext: true,
});
const blockBumpToken = new ServerActionToken<{ v: number }, { done: boolean }>({
  actionName: 'blockBump',
  serverModuleName: 'srv',
  invalidates: ['blockEcho'],
  blockContext: true,
});

// structural parameter instead of ServerData<unknown, unknown>: guard methods (`this is ...`) on
// an unknown instance collapse the negated branch into never, and typed instances are invariant in TIn
const stateOf = (d: { isIdle(): boolean; isLoading(): boolean; isSuccess(): boolean }) => d.isIdle() ? 'idle' : d.isLoading() ? 'loading' : d.isSuccess() ? 'success' : 'error';

function BlockEcho({ q, id }: { q: string; id: string }) {
  const data = useServerAction({ token: blockEchoToken, input: { q } });
  return <div data-id={id}>{stateOf(data)}</div>;
}

function BlockBump() {
  const m = useServerAction({ token: blockBumpToken, start: EServerActionStart.START_MANUAL });
  return (
    <button type="button"
            data-id="block-bump"
            onClick={() => m.start!({ v: 1 })}>
      bump
    </button>
  );
}

function Echo({ q, id, suspense }: { q: string; id: string; suspense?: boolean }) {
  const data = useServerAction({ token: echoToken, input: { q }, suspense });
  return (
    <div data-id={id}
         data-state={stateOf(data)}>
      {data.isSuccess() ? `ok:${data.serverData ? data.serverData.a : 'void'}` : stateOf(data)}
      {data.isError() ? `:${data.serverError.code}` : ''}
    </div>
  );
}

function Bump() {
  const m = useServerAction({ token: bumpToken, start: EServerActionStart.START_MANUAL });
  return (
    <button type="button"
            data-id="bump"
            data-state={stateOf(m)}
            onClick={() => m.start!({ v: 1 })}>
      bump
    </button>
  );
}

/** an awaited call: its answer, or the refusal's code, lands in the button's own attribute */
function Ask() {
  const ask = useServerActionCall(bumpToken);
  const [said, setSaid] = useState('none');
  return (
    <button type="button"
            data-id="ask"
            data-said={said}
            onClick={() => {
              ask({ v: 2 }).then((answer) => setSaid(`ok:${answer.done}`), (e: unknown) => setSaid(e instanceof ServerActionCallError ? `refused:${e.code}` : `threw:${String(e)}`));
            }}>
      ask
    </button>
  );
}

// ---- helpers ----
const REFERENCE = formatTileId({ pkg: 'ed', version: '0.0.1', tile: 'ui', facet: 'component' });
// the node POINTER the hooks under test derive from (NodeContext) — id only; the node's DATA
// goes into the DI-keyed store, exactly as the renderer would put it (primeNode below)
const NODE: INodePointer = { id: 'test-node' };
const primeNode = (di: Parameters<typeof nodeStatesOf>[0]) => nodeStatesOf(di).set('test-node', {
  node: { id: 'test-node', reference: REFERENCE, children: [] },
  ssrRendered: false,
  children: [],
});

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

async function until(what: string, cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`TIMEOUT waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * 9) Where a call comes from: the node on the page shown, for the host to read the block's
 * settings itself — a query asks per block (two blocks, one input: two questions), a mutation
 * says the page shown when it starts.
 */
async function origins(log: (line: string) => void): Promise<void> {
  const fake = new FakeExecutor();
  const di = new DiContainer();
  di.registerServices(ServerDataManager);
  di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, fake);
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
  di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
  const pages = new DefaultPageManager({ id: 'root', reference: 'r', children: [], origin: 'page=home' } as unknown as IBlueprint);
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, pages);
  for (const id of ['form', 'other']) {
    nodeStatesOf(di).set(id, { node: { id, reference: REFERENCE, children: [] }, ssrRendered: false, children: [] });
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(
    <ProvideDi di={di}>
      <ProvideNode value={{ id: 'form' }}>
        <Echo q="p"
              id="p1" />
        <BlockEcho q="o"
                   id="o1" />
        <BlockBump />
      </ProvideNode>
      <ProvideNode value={{ id: 'other' }}>
        <Echo q="p"
              id="p2" />
        <BlockEcho q="o"
                   id="o2" />
      </ProvideNode>
    </ProvideDi>,
  );
  await until('page query deduplicates and block queries ask per block', () => fake.countFor('echo#{"q":"p"}') === 1 && fake.countFor('blockEcho#{"q":"o"}') === 2);
  check(fake.calls.filter((c) => c.actionName === 'echo').every((c) => c.origin === undefined), 'page-scoped token without blockContext omits block origin');
  const blockOrigins = fake.calls.filter((c) => c.actionName === 'blockEcho').map((c) => c.origin).sort();
  check(JSON.stringify(blockOrigins) === JSON.stringify(['page=home&node=form', 'page=home&node=other']), `each block asks from its own node (got ${JSON.stringify(blockOrigins)})`);
  pages.setCurrentPage({ id: 'root', reference: 'r', children: [], origin: 'page=about' } as unknown as IBlueprint);
  host.querySelector('[data-id="block-bump"]')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await until('the mutation starts', () => fake.calls.some((c) => c.actionName === 'blockBump'));
  check(fake.calls.find((c) => c.actionName === 'blockBump')?.origin === 'page=about&node=form', 'a blockContext mutation says the page shown when it starts');
  log('✅ origin: page tokens deduplicate without origin; blockContext tokens send per-node origin');
  root.unmount();
  host.remove();
}

/**
 * 10) An awaited call (useServerActionCall): its answer comes back where it is awaited, a refusal is
 * thrown with the server's code, and a call that succeeds refreshes the queries its token invalidates.
 */
async function awaited(log: (line: string) => void): Promise<void> {
  const fake = new FakeExecutor();
  const di = new DiContainer();
  di.registerServices(ServerDataManager);
  di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, fake);
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
  di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
  primeNode(di);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(
    <ProvideDi di={di}>
      <ProvideNode value={NODE}>
        <Echo q="w"
              id="w" />
        <Ask />
      </ProvideNode>
    </ProvideDi>,
  );
  const attr = (id: string, name: string) => host.querySelector(`[data-id="${id}"]`)?.getAttribute(name);
  await until('the query asks', () => fake.countFor('echo#{"q":"w"}') === 1);
  fake.resolve('{"q":"w"}', { output: { a: 'W' } });
  await until('the query lands', () => attr('w', 'data-state') === 'success');
  const click = () => host.querySelector('[data-id="ask"]')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  click();
  await until('the call goes out', () => fake.calls.some((c) => c.actionName === 'bump' && JSON.stringify(c.input) === '{"v":2}'));
  fake.resolve('bump#call', { output: { done: true } });
  await until('the answer is awaited', () => attr('ask', 'data-said') === 'ok:true');
  await until('a success refreshes what the token invalidates', () => fake.countFor('echo#{"q":"w"}') === 2);
  fake.resolve('{"q":"w"}', { output: { a: 'W2' } });
  click();
  await until('the second call goes out', () => fake.calls.filter((c) => c.actionName === 'bump').length === 2);
  fake.resolve('bump#call', { error: { code: 'FORBIDDEN', message: 'no' } });
  await until('a refusal is thrown with its code', () => attr('ask', 'data-said') === 'refused:FORBIDDEN');
  check(fake.countFor('echo#{"q":"w"}') === 2, 'a refusal invalidates nothing');
  log('✅ awaited call: the answer where it is awaited, a refusal thrown, a success invalidates');
  root.unmount();
  host.remove();
}

export async function run(log: (line: string) => void): Promise<void> {
  const fake = new FakeExecutor();
  const di = new DiContainer();
  di.registerServices(ServerDataManager);
  di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, fake);
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
  di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null); // browser: no ssr recorder
  primeNode(di);
  const manager = di.getByToken(SERVER_DATA_MANAGER) as ServerDataManager;

  // white-box peek at entry subscriptions: uSES subscribes in an EFFECT, and preact flushes effects
  // via rAF after a SYNC render — a scenario must not unmount before the subscription actually landed
  const listenersOf = (keyMatch: string): number => {
    const entries = (manager as unknown as { entries: Map<string, { listeners: Set<unknown> }> }).entries;
    for (const [k, e] of entries) if (k.includes(keyMatch)) return e.listeners.size;
    return -1;
  };

  const host = document.createElement('div');
  document.body.appendChild(host);
  const attr = (id: string, name: string) => host.querySelector(`[data-id="${id}"]`)?.getAttribute(name);
  const text = (id: string) => host.querySelector(`[data-id="${id}"]`)?.textContent ?? '';

  const root = createRoot(host);
  root.render(
    <ProvideDi di={di}>
      <ProvideNode value={NODE}>
        <Echo q="x"
              id="a" />
        <Echo q="x"
              id="b" />
        <Echo q="y"
              id="c" />
        <Echo q="err"
              id="e" />
        <Echo q="void"
              id="v" />
        <Suspense fallback={<div data-id="sus-fallback">fallback</div>}>
          <Echo q="s"
                id="s"
                suspense />
        </Suspense>
        <Bump />
      </ProvideNode>
    </ProvideDi>,
  );

  // 1) query dedupe by key: a+b share one request; distinct inputs are distinct requests
  await until('initial loading states', () => attr('a', 'data-state') === 'loading' && attr('c', 'data-state') === 'loading');
  check(fake.countFor('echo#{"q":"x"}') === 1, `same-key queries deduped (got ${fake.countFor('echo#{"q":"x"}')})`);
  check(fake.countFor('echo#{"q":"y"}') === 1, 'distinct input = distinct request');
  log('✅ query: auto-start, cache key dedupe, distinct inputs');

  // 2) suspense opt-in: the boundary shows the fallback while loading
  check(host.querySelector('[data-id="sus-fallback"]') !== null, 'suspense fallback visible while loading');
  check(host.querySelector('[data-id="s"]') === null, 'suspended content not mounted yet');

  // 3) resolutions: success / shared success / error / VOID output is a success (legacy trap №3)
  fake.resolve('{"q":"x"}', { output: { a: 'X1' } });
  await until('a+b success', () => text('a') === 'ok:X1' && text('b') === 'ok:X1');
  fake.resolve('{"q":"err"}', { error: { code: 'BOOM' } });
  await until('e error', () => attr('e', 'data-state') === 'error' && text('e').includes('BOOM'));
  fake.resolve('{"q":"void"}', {});
  await until('v void success', () => text('v') === 'ok:void');
  fake.resolve('{"q":"s"}', { output: { a: 'S' } });
  await until('suspense resolved', () => text('s') === 'ok:S' && host.querySelector('[data-id="sus-fallback"]') === null);
  fake.resolve('{"q":"y"}', { output: { a: 'Y' } });
  await until('c success', () => text('c') === 'ok:Y');
  log('✅ resolution: success, error code surfaced, void output = success, suspense boundary released');

  // 4) mutation (START_MANUAL): idle until triggered; the input travels with start()
  check(attr('bump', 'data-state') === 'idle', 'mutation idles before trigger');
  const echoCallsBefore = fake.calls.filter((c) => c.actionName === 'echo').length;
  host.querySelector('[data-id="bump"]')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await until('bump loading', () => attr('bump', 'data-state') === 'loading');
  const bumpCall = fake.calls.find((c) => c.actionName === 'bump');
  check(!!bumpCall && JSON.stringify(bumpCall.input) === '{"v":1}', 'trigger input reaches the transport');

  // 5) invalidation by tag: success refetches ACTIVE echo queries; stale data stays visible meanwhile
  fake.resolve('bump#manual', { output: { done: true } });
  await until('bump success', () => attr('bump', 'data-state') === 'success');
  await until(
    'echo queries refetch',
    () => fake.calls.filter((c) => c.actionName === 'echo').length === echoCallsBefore + 5,
  );
  check(text('a') === 'ok:X1', 'stale success stays visible during refetch (no loading blink)');
  fake.resolve('{"q":"x"}', { output: { a: 'X2' } });
  await until('a+b fresh after invalidation', () => text('a') === 'ok:X2' && text('b') === 'ok:X2');
  for (const q of ['y', 'err', 'void', 's']) fake.resolve(`{"q":"${q}"}`, { output: { a: `fresh-${q}` } });
  await until('error entry recovered by refetch', () => text('e') === 'ok:fresh-err');
  log('✅ mutation: manual trigger + tag invalidation → stale-while-refetch, error entry recovers');

  // 6) cache hit across mounts: a NEW component on an existing key renders without a new request
  const treeWith = (extra: ReactNode) => (
    <ProvideDi di={di}>
      <ProvideNode value={NODE}>
        <Echo q="x"
              id="late" />
        <Bump />
        {extra}
      </ProvideNode>
    </ProvideDi>
  );
  const callsBefore = fake.calls.length;
  root.render(treeWith(null));
  await until('late mount served from cache', () => text('late') === 'ok:X2');
  check(fake.calls.length === callsBefore, 'no new request for a cached key');
  log('✅ cache: late mount served from the existing entry, zero requests');

  // 7) invalidation DURING an in-flight refetch (the race the old !inflight guard swallowed):
  //    the pre-write try is cancelled on the wire, its zombie landing is discarded by generation
  const clickBump = () => host.querySelector('[data-id="bump"]')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const xCalls = () => fake.countFor('echo#{"q":"x"}');
  const xBefore = xCalls();
  clickBump();
  fake.resolve('bump#manual', { output: { done: true } });
  await until('x refetch #1 in flight', () => xCalls() === xBefore + 1);
  check(text('late') === 'ok:X2', 'stale success visible while refetch #1 flies');
  clickBump();
  fake.resolve('bump#manual', { output: { done: true } });
  await until('x refetch #2 supersedes #1', () => xCalls() === xBefore + 2);
  check(fake.abortedFor('{"q":"x"}') === 1, 'superseded pre-write try cancelled on the wire');
  fake.resolveAborted('{"q":"x"}', { output: { a: 'ZOMBIE' } });
  await new Promise((r) => setTimeout(r, 30));
  check(text('late') === 'ok:X2', 'zombie landing discarded by generation (stale still shown)');
  fake.resolve('{"q":"x"}', { output: { a: 'X3' } });
  await until('newest generation wins', () => text('late') === 'ok:X3');
  log('✅ cancellation: invalidate-during-inflight aborts + orphans the stale try, newest wins');

  // 8) unmount with a request in flight → cancelled; remount → revived. Same axis covers a hook
  //    switching cache keys (debounced-search style): the old key's entry loses its last listener.
  root.render(treeWith(<Echo q="z"
                             id="z" />));
  await until('z starts loading', () => attr('z', 'data-state') === 'loading');
  check(fake.countFor('echo#{"q":"z"}') === 1, 'fresh key fires one request');
  await until('z subscription flushed', () => listenersOf('{"q":"z"}') === 1);
  root.render(treeWith(null));
  await until('z cancelled after unmount', () => fake.abortedFor('{"q":"z"}') === 1);
  fake.rejectAborted('{"q":"z"}'); // what real fetch does on abort — the manager must swallow it
  root.render(treeWith(<Echo q="z"
                             id="z2" />));
  await until('z revived on remount', () => fake.countFor('echo#{"q":"z"}') === 2);
  fake.resolve('{"q":"z"}', { output: { a: 'Z' } });
  await until('revived request lands', () => text('z2') === 'ok:Z');
  log('✅ cancellation: unmount aborts the orphaned request, remount revives with a fresh one');

  root.unmount();
  host.remove();
  await origins(log);
  await awaited(log);
}

