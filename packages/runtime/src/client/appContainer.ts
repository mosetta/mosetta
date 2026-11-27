import { DiContainer } from '@mosetta/di';
import type { IBlueprintNode, IBlueprint } from '@mosetta/core';
import { NOOP_TELEMETRY } from '@mosetta/telemetry';
import type { IClientTelemetryConfig } from '@mosetta/telemetry';
import { ClientTelemetry } from '@mosetta/telemetry/client';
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
import { DomHeadWriter, HEAD_WRITER_TOKEN, IHeadWriter, ISsrRenderChannel } from './headWriter';
import { browserRouterHost, ClientRouter, InertRouter, ROUTER_TOKEN } from './router';

// The WELL-KNOWN global the modules holder lives under. The browser bootstrap
// (@mosetta/runtime) publishes it, the server ssr module publishes its isolate twin — the app
// container reads it by name in both worlds (an app Component renders on the server too, so it
// cannot go through DOM attributes; SSR epic).
export const MODULES_HOLDER_GLOBAL = '__mosettaModules__';

interface IBrowserModulesHolder extends Record<string, ITilesHolder> {
}

// read the well-known holder global by name — works in the browser AND in the ssr isolate
function extractClientModulesHolder(name: string): ITilesHolder {
  const globalHolder = globalThis as unknown as IBrowserModulesHolder;

  return globalHolder[name];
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

// The BASE registrations every app root needs (modules holder + page manager). Created INSIDE the
// app's Component via `useState(() => createAppContainer(...))` — a fresh container per mount,
// which on the server means per request/render: nothing leaks between requests of a cached
// isolate. App-specific services (e.g. registerServerActionClient) are added by the app right
// after this call, in the same initializer. MUST stay pure: React StrictMode double-invokes
// useState initializers in dev.
export function createAppContainer({ moduleTreeNode, ssrChannel, headWriter, parentDi, preview }: ICreateAppContainerOptions): DiContainer {
  const di = new DiContainer();
  di.registerValueOfToken(TILES_HOLDER_TOKEN, extractClientModulesHolder(MODULES_HOLDER_GLOBAL));
  // page manager → usePage()/the fallback path (ComponentErrorHandler reads page.fallback)
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager(moduleTreeNode as IBlueprint));
  // head writing: what the host asked for, else the server channel when rendering server-side,
  // else the DOM twin
  di.registerValueOfToken(HEAD_WRITER_TOKEN, headWriter ?? ssrChannel ?? new DomHeadWriter());
  // the channel as plain DATA — lazily-wired slices read it to pick their env
  di.registerValueOfToken(SSR_RENDER_CHANNEL_TOKEN, ssrChannel ?? null);
  // the parent application's container, whole (the Unity-editor door; null for a page's own boot)
  di.registerValueOfToken(PARENT_DI_TOKEN, parentDi ?? null);
  // the editor's views of reference providers — empty unless an editor's bridge fills them
  di.registerValueOfToken(REF_VIEWS_TOKEN, new MemoryRefViews());
  // previewness is a container fact (PREVIEW_TYPE_TOKEN): the mount option wins — it speaks
  // about THIS mounted specimen — the realm mark covers a whole preview iframe, the rest is live
  const realmPreview = typeof window !== 'undefined'
    && (window as { __mosettaPreview?: boolean }).__mosettaPreview === true;
  di.registerValueOfToken(PREVIEW_TYPE_TOKEN, preview?.type ?? (realmPreview ? FULL_APP_PREVIEW : null));
  // the facet-declared environment of a specimen: services that arrange the component's world
  if (preview?.services?.length) di.registerServices(...preview.services);
  // the client router (ADR-0051): alive for the page's OWN boot in a browser — not on the server,
  // not in a preview realm (the agent lives in the tree, a move would unmount it), not in a
  // hosted mount (a panel is not the page). Listening starts when the root mounts (attach)
  const ownBoot = typeof window !== 'undefined' && !ssrChannel && !parentDi && !preview && !realmPreview;
  const holder = di.getByToken(TILES_HOLDER_TOKEN);
  di.registerValueOfToken(ROUTER_TOKEN, ownBoot && holder?.prepare
    ? new ClientRouter(browserRouterHost(), di.getByToken(PAGE_MANAGER_TOKEN), holder, di.getByToken(HEAD_WRITER_TOKEN))
    : new InertRouter());
  // Browser telemetry batcher: one instance per traceId (safe across StrictMode double-init).
  // Config comes from <script id="mosettaTelemetry"> (stamped per-response even on edge cache hits)
  // or falls back to `envelope.telemetry`.
  let envelopeTelemetry = (moduleTreeNode as { telemetry?: IClientTelemetryConfig }).telemetry;
  if (!envelopeTelemetry && typeof document !== 'undefined') {
    const el = document.getElementById('mosettaTelemetry');
    if (el?.textContent) {
      try {
        envelopeTelemetry = JSON.parse(el.textContent) as IClientTelemetryConfig;
      } catch {
        envelopeTelemetry = undefined;
      }
    }
  }
  if (ownBoot && envelopeTelemetry?.ingestUrl && envelopeTelemetry.traceId) {
    const g = globalThis as { __mosettaTelemetry__?: ClientTelemetry; __mosettaTraceId__?: string };
    const existing = g.__mosettaTelemetry__;
    const client = existing && existing.config.traceId === envelopeTelemetry.traceId
      ? existing
      : new ClientTelemetry(envelopeTelemetry);
    g.__mosettaTelemetry__ = client;
    g.__mosettaTraceId__ = envelopeTelemetry.traceId;
    di.registerValueOfToken(TELEMETRY_TOKEN, client.handle);
  } else {
    di.registerValueOfToken(TELEMETRY_TOKEN, NOOP_TELEMETRY);
  }
  return di;
}
