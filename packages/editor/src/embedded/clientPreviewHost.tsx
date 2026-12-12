// Client-side IPreviewFrameHost: mounts a live Mosetta page tree directly into the Canvas iframe's
// document (about:blank), mirrors parent styles/fonts, wires the real PreviewAgent over a direct
// MessageChannel, and re-renders live tree updates immediately with zero server round-trips.
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { DiContainer } from '@mosetta/di';
import type { IBlueprint } from '@mosetta/core';
import type { IPageDoc } from '@mosetta/content';
import { BlueprintRoot, usePageOf } from '@mosetta/react/internal';
import {
  DefaultPageManager,
  FULL_APP_PREVIEW,
  HEAD_WRITER_TOKEN,
  InertRouter,
  MemoryRefViews,
  NullHeadWriter,
  PAGE_MANAGER_TOKEN,
  PARENT_DI_TOKEN,
  PREVIEW_TYPE_TOKEN,
  REF_VIEWS_TOKEN,
  ROUTER_TOKEN,
  SSR_RENDER_CHANNEL_TOKEN,
  TILES_HOLDER_TOKEN,
} from '@mosetta/runtime/client';
import type { ITilesHolder } from '@mosetta/runtime/client';
import { PreviewAgent } from '../../tiles/previewBridge/previewAgent';
import { PreviewLandingTree } from '../../tiles/previewBridge/landing';
import type { IPreviewFrameHost } from '../../tiles/canvas/previewFrameHost';

interface ILivePreviewTreeProps {
  readonly di: DiContainer;
  readonly manager: DefaultPageManager;
}

function copyParentStyles(targetDoc: Document): void {
  const head = targetDoc.head;
  head.innerHTML = '';
  const baseReset = targetDoc.createElement('style');
  baseReset.textContent = 'html, body { margin: 0; padding: 0; background: #090a0d; color: #f2ede4; }';
  head.appendChild(baseReset);
  for (const node of document.querySelectorAll('link[rel="stylesheet"], style')) {
    head.appendChild(node.cloneNode(true));
  }
}

function LivePreviewTree({ di, manager }: ILivePreviewTreeProps): ReactElement {
  const page = usePageOf(manager);
  return (
    <>
      {(page?.children ?? []).map((child) => (
        <BlueprintRoot key={`${child.id}@${child.reference}`}
                       di={di}
                       moduleTreeNode={child} />
      ))}
    </>
  );
}

/** In-browser preview frame host rendering live blueprint updates into a same-origin iframe. */
export class ClientPreviewFrameHost implements IPreviewFrameHost {
  constructor(
    private readonly tilesHolder: ITilesHolder,
    private readonly landingAgentRef: string,
  ) {}

  mount(
    iframe: HTMLIFrameElement,
    initialDoc: IPageDoc,
    connect: (port: MessagePort) => void,
  ): () => void {
    const win = iframe.contentWindow;
    const doc = iframe.contentDocument;
    if (!win || !doc) return () => undefined;

    copyParentStyles(doc);
    const mountEl = this.prepareMountNode(doc);
    const { previewDi, pageManager, refViews } = this.createPreviewContainer(initialDoc);

    const root = createRoot(mountEl);
    root.render(
      <LivePreviewTree di={previewDi}
                       manager={pageManager} />,
    );

    let latestPage = initialDoc as unknown as IBlueprint;
    const channel = new MessageChannel();
    const agent = new PreviewAgent({
      win,
      port: channel.port2,
      applyPage: (next) => {
        latestPage = next;
        pageManager.setCurrentPage(next);
      },
      applyLanding: (at) => {
        pageManager.setCurrentPage(PreviewLandingTree.withLanding(latestPage, at, this.landingAgentRef));
      },
      applyViews: (views) => {
        refViews.set(views);
      },
    });
    connect(channel.port1);
    agent.start();

    return () => {
      agent.stop();
      channel.port1.close();
      channel.port2.close();
      queueMicrotask(() => root.unmount());
    };
  }

  private prepareMountNode(doc: Document): HTMLDivElement {
    doc.body.innerHTML = '';
    const mountEl = doc.createElement('div');
    mountEl.id = 'mosetta-embedded-preview-root';
    doc.body.appendChild(mountEl);
    return mountEl;
  }

  private createPreviewContainer(initialDoc: IPageDoc): {
    readonly previewDi: DiContainer;
    readonly pageManager: DefaultPageManager;
    readonly refViews: MemoryRefViews;
  } {
    const previewDi = new DiContainer();
    const pageManager = new DefaultPageManager(initialDoc);
    const refViews = new MemoryRefViews();
    previewDi.registerValueOfToken(TILES_HOLDER_TOKEN, this.tilesHolder);
    previewDi.registerValueOfToken(PAGE_MANAGER_TOKEN, pageManager);
    previewDi.registerValueOfToken(HEAD_WRITER_TOKEN, new NullHeadWriter());
    previewDi.registerValueOfToken(SSR_RENDER_CHANNEL_TOKEN, null);
    previewDi.registerValueOfToken(PARENT_DI_TOKEN, null);
    previewDi.registerValueOfToken(REF_VIEWS_TOKEN, refViews);
    previewDi.registerValueOfToken(PREVIEW_TYPE_TOKEN, FULL_APP_PREVIEW);
    previewDi.registerValueOfToken(ROUTER_TOKEN, new InertRouter());
    return { previewDi, pageManager, refViews };
  }
}
