import { DiContainer } from '@mosetta/di';
import type { IBlueprintNode, IBlueprint } from '@mosetta/core';
import { NOOP_TELEMETRY } from '@mosetta/telemetry-core';
import type { IClientTelemetryConfig, ITelemetry } from '@mosetta/telemetry-core';
import { ClientTelemetry } from '@mosetta/telemetry-core/client';
import { DefaultPageManager, PAGE_MANAGER_TOKEN } from './pageManager';
import { MemoryRefViews, REF_VIEWS_TOKEN } from './refs';
import {
  FULL_APP_PREVIEW,
  ITilesHolder,
  IMountPreview,
  TILES_HOLDER_TOKEN,
  PARENT_DI_TOKEN,
  PREVIEW_TYPE_TOKEN,
  SSR_RENDER_CHANNEL_TOKEN,
  TELEMETRY_TOKEN,
} from './tokens';
import type { TPreviewType } from './tokens';
import { DomHeadWriter, HEAD_WRITER_TOKEN, IHeadWriter, ISsrRenderChannel } from './headWriter';
import {
  BrowserHttpResponseControl,
  HTTP_RESPONSE_TOKEN,
  NullHttpResponseControl,
  SsrHttpResponseControl,
} from './httpResponse';
import type { IBrowserHttpResponsePolicy, IHttpResponseControl } from './httpResponse';
import { browserRouterHost, ClientRouter, InertRouter, IRouter, ROUTER_TOKEN } from './router';

// The browser bootstrap publishes its holder here. SSR passes a request-local holder
// through the channel so concurrent renders can use independent version policies.
export const MODULES_HOLDER_GLOBAL = '__mosettaModules__';

interface IBrowserModulesHolder extends Record<string, ITilesHolder> {}

function extractClientModulesHolder(name: string): ITilesHolder {
  const globalHolder = globalThis as unknown as IBrowserModulesHolder;
  return globalHolder[name];
}

function isRealmPreview(): boolean {
  return typeof window !== 'undefined'
    && (window as { __mosettaPreview?: boolean }).__mosettaPreview === true;
}

function resolvePreviewType(preview: IMountPreview | undefined, realmPreview: boolean): TPreviewType | null {
  return preview?.type ?? (realmPreview ? FULL_APP_PREVIEW : null);
}

function createRouterForContainer(di: DiContainer, ownBoot: boolean): IRouter {
  const holder = di.getByToken(TILES_HOLDER_TOKEN);
  if (!ownBoot || !holder?.prepare) return new InertRouter();
  return new ClientRouter({
    host: browserRouterHost(),
    manager: di.getByToken(PAGE_MANAGER_TOKEN),
    holder,
    head: di.getByToken(HEAD_WRITER_TOKEN),
  });
}

function readTelemetryConfig(moduleTreeNode: IBlueprintNode): IClientTelemetryConfig | undefined {
  const fromEnvelope = (moduleTreeNode as { telemetry?: IClientTelemetryConfig }).telemetry;
  if (fromEnvelope) return fromEnvelope;
  if (typeof document === 'undefined') return undefined;
  const el = document.getElementById('mosettaTelemetry');
  if (!el?.textContent) return undefined;
  try {
    return JSON.parse(el.textContent) as IClientTelemetryConfig;
  } catch {
    // fallback: malformed telemetry script JSON degrades safely to disabled browser telemetry
    return undefined;
  }
}

function resolveTelemetryHandle(moduleTreeNode: IBlueprintNode, ownBoot: boolean): ITelemetry {
  if (!ownBoot) return NOOP_TELEMETRY;
  const config = readTelemetryConfig(moduleTreeNode);
  if (!config?.ingestUrl || !config.traceId) return NOOP_TELEMETRY;
  const g = globalThis as { __mosettaTelemetry__?: ClientTelemetry; __mosettaTraceId__?: string };
  const existing = g.__mosettaTelemetry__;
  const client = existing && existing.config.traceId === config.traceId
    ? existing
    : new ClientTelemetry(config);
  g.__mosettaTelemetry__ = client;
  g.__mosettaTraceId__ = config.traceId;
  return client.handle;
}

export interface ICreateAppContainerOptions {
  moduleTreeNode: IBlueprintNode;
  /** the container of the application that MOUNTED this one (IMountOptions.parentDi) */
  parentDi?: DiContainer;
  /** the host's word that this application is a specimen (IMountOptions.preview) */
  preview?: IMountPreview;
  // present ONLY during a server render — the ssr module threads its per-request head channel
  // through the Component prop; pass the WHOLE props object so it rides along
  ssrChannel?: ISsrRenderChannel;
  /**
   * Where the tree's head writes go, when the default is wrong. A page writes into its own
   * document; a HOST that renders someone else's module inside ITS document (the editor
   * previewing a block) must not let those writes reach its own head — see NullHeadWriter.
   */
  headWriter?: IHeadWriter;
}

function readRedirectPolicy(moduleTreeNode: IBlueprintNode): IBrowserHttpResponsePolicy {
  const policy = (moduleTreeNode as { redirectPolicy?: IBrowserHttpResponsePolicy }).redirectPolicy;
  return policy && typeof policy === 'object' ? policy : {};
}

function createHttpResponseControl(options: {
  readonly ssrChannel?: ISsrRenderChannel;
  readonly isPreview: boolean;
  readonly router: IRouter;
  readonly moduleTreeNode: IBlueprintNode;
}): IHttpResponseControl {
  if (options.ssrChannel) return new SsrHttpResponseControl(options.ssrChannel);
  if (options.isPreview) return new NullHttpResponseControl();
  return new BrowserHttpResponseControl(options.router, readRedirectPolicy(options.moduleTreeNode));
}

/**
 * Build the base DI container every app root needs (modules holder, page manager, head writer,
 * router, previewness, and telemetry). Must stay pure for React StrictMode double initialization.
 */
export function createAppContainer({ moduleTreeNode, ssrChannel, headWriter, parentDi, preview }: ICreateAppContainerOptions): DiContainer {
  const di = new DiContainer();
  di.registerValueOfToken(TILES_HOLDER_TOKEN, ssrChannel?.holder ?? extractClientModulesHolder(MODULES_HOLDER_GLOBAL));
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager(moduleTreeNode as IBlueprint));
  di.registerValueOfToken(HEAD_WRITER_TOKEN, headWriter ?? ssrChannel ?? new DomHeadWriter());
  di.registerValueOfToken(SSR_RENDER_CHANNEL_TOKEN, ssrChannel ?? null);
  di.registerValueOfToken(PARENT_DI_TOKEN, parentDi ?? null);
  di.registerValueOfToken(REF_VIEWS_TOKEN, new MemoryRefViews());

  const realmPreview = isRealmPreview();
  const previewType = resolvePreviewType(preview, realmPreview);
  di.registerValueOfToken(PREVIEW_TYPE_TOKEN, previewType);
  if (preview?.services?.length) di.registerServices(...preview.services);

  const ownBoot = typeof window !== 'undefined' && !ssrChannel && !parentDi && !preview && !realmPreview;
  const router = createRouterForContainer(di, ownBoot);
  di.registerValueOfToken(ROUTER_TOKEN, router);
  di.registerValueOfToken(HTTP_RESPONSE_TOKEN, createHttpResponseControl({
    ssrChannel,
    isPreview: previewType !== null,
    router,
    moduleTreeNode,
  }));
  di.registerValueOfToken(TELEMETRY_TOKEN, resolveTelemetryHandle(moduleTreeNode, ownBoot));
  return di;
}
