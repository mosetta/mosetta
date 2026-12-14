import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { Errors } from '@mosetta/core';
import type { IBlueprint, IBlueprintNode, IRouteMatch, ITileReference } from '@mosetta/core';
import { DiContainer } from '@mosetta/di';
import { BlueprintRoot } from '@mosetta/react/internal';
import type { IComponentSide } from '@mosetta/react';
import {
  DefaultPageManager,
  FULL_APP_PREVIEW,
  HEAD_WRITER_TOKEN,
  InertRouter,
  MemoryRefViews,
  NullHeadWriter,
  PAGE_MANAGER_TOKEN,
  PALETTE_PREVIEW,
  PARENT_DI_TOKEN,
  PREVIEW_TYPE_TOKEN,
  REF_VIEWS_TOKEN,
  ROUTER_TOKEN,
  SSR_RENDER_CHANNEL_TOKEN,
  TELEMETRY_TOKEN,
  TILES_HOLDER_TOKEN,
} from '@mosetta/runtime/client';
import type { ILoadedTile, ITilesHolder, TPreviewType } from '@mosetta/runtime/client';
import { ServerDataManager } from '@mosetta/server-action/client';
import {
  CLIENT_SERIALIZER_TOKEN,
  JsonClientSerializer,
  SERVER_ACTION_EXECUTOR_TOKEN,
} from '@mosetta/server-action/core';
import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';
import type { IServerSide } from '@mosetta/server-action/server';
import { NOOP_TELEMETRY } from '@mosetta/telemetry-core';
import type { ActionTestEnv } from './actionEnv';
import { applyDiOverrides } from './diFixtures';
import type { TDiOverride } from './diFixtures';
import { DomTestHost } from './domHost';
import {
  flushMicrotasks,
  resolveDomElement,
  setNativeInputValue,
  waitForAssertion,
} from './domActions';
import type { IWaitForOptions } from './domActions';
import { MockServerActionExecutor } from './mockActionExecutor';
import type { IRecordedActionCall, TMockActionHandler } from './mockActionExecutor';

export type { IWaitForOptions } from './domActions';

export interface ITestChildTile {
  readonly id?: string;
  readonly reference?: string;
  readonly tile: IComponentSide<Record<string, unknown>> | IComponentSide<unknown>;
  readonly settings?: Record<string, unknown>;
  readonly slot?: string;
  readonly children?: readonly ITestChildTile[];
}

export interface IRenderTileOptions<TSettings> {
  readonly settings?: Partial<TSettings>;
  readonly children?: readonly ITestChildTile[];
  readonly actions?: Readonly<Record<string, TMockActionHandler>>;
  readonly serverSide?: IServerSide | ActionTestEnv;
  readonly previewMode?: boolean | TPreviewType;
  readonly route?: IRouteMatch;
  readonly reference?: string;
  readonly nodeId?: string;
  readonly url?: string;
  readonly di?: (container: DiContainer) => void;
  readonly diOverrides?: readonly TDiOverride[];
}

export interface IRenderedTile<TSettings> {
  readonly container: HTMLElement;
  readonly document: Document;
  readonly di: DiContainer;
  readonly actionCalls: readonly IRecordedActionCall[];
  text(): string;
  query<E extends Element = Element>(selector: string): E | null;
  queryAll<E extends Element = Element>(selector: string): E[];
  click(target: string | Element): Promise<void>;
  input(target: string | HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  rerender(nextSettings: Partial<TSettings>): Promise<void>;
  flush(ticks?: number): Promise<void>;
  waitFor<T>(assertion: () => T, options?: IWaitForOptions): Promise<T>;
  unmount(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const DEFAULT_TILE_REF = '@test/app@0.0.1/tile';
const DEFAULT_NODE_ID = 'tile-1';
const TILE_REF_RE = /^(@[^/@]+\/[^/@]+|[^/@]+)@([^/]+)\/([^/]+)$/;

function parseTileRef(reference: string): ITileReference {
  const match = TILE_REF_RE.exec(reference);
  if (match) return { namespace: match[1], version: match[2], name: match[3], type: 'component' };
  return { namespace: '@test/app', version: '0.0.1', name: reference, type: 'component' };
}

function resolvePreviewMode(previewMode: boolean | TPreviewType | undefined): TPreviewType | null {
  if (previewMode === true) return FULL_APP_PREVIEW;
  if (previewMode === PALETTE_PREVIEW || previewMode === FULL_APP_PREVIEW) return previewMode;
  return null;
}

function registerTreeTiles(
  modules: Map<string, ILoadedTile>,
  children: readonly ITestChildTile[],
  counter: { next: number },
): IBlueprintNode[] {
  return children.map((child) => {
    const index = counter.next++;
    const reference = child.reference ?? `@test/app@0.0.1/child${index}`;
    const defaults = typeof child.tile.defaultSettings === 'function'
      ? (child.tile.defaultSettings() as Record<string, unknown>)
      : {};
    modules.set(reference, { reference: parseTileRef(reference), module: child.tile });
    return {
      id: child.id ?? `child-${index}`,
      reference,
      slot: child.slot,
      settings: { ...defaults, ...(child.settings ?? {}) },
      children: registerTreeTiles(modules, child.children ?? [], counter),
    };
  });
}

function buildTestContainer(options: {
  readonly blueprint: IBlueprint;
  readonly holder: ITilesHolder;
  readonly executor: MockServerActionExecutor;
  readonly previewType: TPreviewType | null;
  readonly configureDi?: (container: DiContainer) => void;
  readonly diOverrides?: readonly TDiOverride[];
}): { readonly di: DiContainer; readonly pageManager: DefaultPageManager } {
  const di = new DiContainer();
  const pageManager = new DefaultPageManager(options.blueprint);
  di.registerValueOfToken(TILES_HOLDER_TOKEN, options.holder);
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, pageManager);
  di.registerValueOfToken(HEAD_WRITER_TOKEN, new NullHeadWriter());
  di.registerValueOfToken(SSR_RENDER_CHANNEL_TOKEN, null);
  di.registerValueOfToken(PARENT_DI_TOKEN, null);
  di.registerValueOfToken(REF_VIEWS_TOKEN, new MemoryRefViews());
  di.registerValueOfToken(PREVIEW_TYPE_TOKEN, options.previewType);
  di.registerValueOfToken(ROUTER_TOKEN, new InertRouter());
  di.registerValueOfToken(TELEMETRY_TOKEN, NOOP_TELEMETRY);
  di.registerValueOfToken(CLIENT_SERIALIZER_TOKEN, new JsonClientSerializer());
  di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
  di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
  di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, options.executor);
  di.registerServices(ServerDataManager);
  if (options.diOverrides && options.diOverrides.length > 0) {
    applyDiOverrides(di, options.diOverrides);
  }
  options.configureDi?.(di);
  return { di, pageManager };
}

interface IHandleParams {
  readonly host: DomTestHost;
  readonly di: DiContainer;
  readonly pageManager: DefaultPageManager;
  readonly executor: MockServerActionExecutor;
  readonly root: Root;
  readonly makeBlueprint: (settings: Record<string, unknown>) => IBlueprint;
  readonly initialSettings: Record<string, unknown>;
}

function createRenderedHandle<TSettings>(params: IHandleParams): IRenderedTile<TSettings> {
  let currentSettings = params.initialSettings;
  let unmounted = false;

  const unmount = async (): Promise<void> => {
    if (unmounted) return;
    unmounted = true;
    act(() => {
      params.root.unmount();
    });
    params.di.dispose();
    params.executor.dispose();
    params.host.dispose();
    await Promise.resolve();
  };

  return {
    container: params.host.container,
    document: params.host.document,
    di: params.di,
    actionCalls: params.executor.calls,
    text: () => (params.host.container.textContent ?? '').trim(),
    query: <E extends Element = Element>(selector: string) => params.host.container.querySelector<E>(selector),
    queryAll: <E extends Element = Element>(selector: string) => Array.from(params.host.container.querySelectorAll<E>(selector)),
    async click(target: string | Element): Promise<void> {
      const el = resolveDomElement(params.host.container, target) as HTMLElement;
      act(() => {
        el.click();
      });
      await flushMicrotasks();
    },
    async input(target: string | HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
      const el = resolveDomElement(params.host.container, target) as HTMLInputElement | HTMLTextAreaElement;
      act(() => {
        setNativeInputValue(el, value);
        el.dispatchEvent(new params.host.window.Event('input', { bubbles: true }));
        el.dispatchEvent(new params.host.window.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async rerender(nextSettings: Partial<TSettings>): Promise<void> {
      currentSettings = { ...currentSettings, ...(nextSettings as Record<string, unknown>) };
      const next = params.makeBlueprint(currentSettings);
      act(() => {
        params.pageManager.setCurrentPage(next);
        params.root.render(createElement(BlueprintRoot, { di: params.di, moduleTreeNode: next }));
      });
      await flushMicrotasks();
    },
    flush: (ticks = 4) => flushMicrotasks(ticks),
    waitFor: waitForAssertion,
    unmount,
    [Symbol.asyncDispose]: unmount,
  };
}

/**
 * Mounts a Mosetta React tile (`defineComponentSide`) inside a real `BlueprintRoot` and DI
 * container with controlled settings, child tiles, route params, preview mode, and mockable
 * `useServerAction` responses.
 */
export async function renderTile<TSettings = Record<string, unknown>>(
  tile: IComponentSide<TSettings>,
  options: IRenderTileOptions<TSettings> = {},
): Promise<IRenderedTile<TSettings>> {
  const host = new DomTestHost(options.url);
  const reference = options.reference ?? DEFAULT_TILE_REF;
  const nodeId = options.nodeId ?? DEFAULT_NODE_ID;
  const defaults = typeof tile.defaultSettings === 'function'
    ? (tile.defaultSettings() as Record<string, unknown>)
    : {};
  const initialSettings: Record<string, unknown> = {
    ...defaults,
    ...(options.settings as Record<string, unknown> | undefined),
  };

  const modules = new Map<string, ILoadedTile>([
    [reference, { reference: parseTileRef(reference), module: tile }],
  ]);
  const childNodes = registerTreeTiles(modules, options.children ?? [], { next: 1 });
  const holder: ITilesHolder = { getModule: (id) => modules.get(id) as ILoadedTile };
  const makeBlueprint = (settings: Record<string, unknown>): IBlueprint => ({
    id: nodeId,
    reference,
    pattern: options.route?.pattern ?? '/',
    settings,
    children: childNodes,
    ...(options.route ? { route: options.route } : {}),
  });

  const blueprint = makeBlueprint(initialSettings);
  const executor = new MockServerActionExecutor(options.actions, options.serverSide);
  const { di, pageManager } = buildTestContainer({
    blueprint,
    holder,
    executor,
    previewType: resolvePreviewMode(options.previewMode),
    configureDi: options.di,
    diOverrides: options.diOverrides,
  });

  const root = createRoot(host.container);
  try {
    act(() => {
      root.render(createElement(BlueprintRoot, { di, moduleTreeNode: blueprint }));
    });
    await flushMicrotasks();
  } catch (caught) {
    root.unmount();
    di.dispose();
    executor.dispose();
    host.dispose();
    throw Errors.toError(caught);
  }

  return createRenderedHandle<TSettings>({
    host,
    di,
    pageManager,
    executor,
    root,
    makeBlueprint,
    initialSettings,
  });
}
