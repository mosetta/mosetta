// Scoped per-panel and per-tab-row DI handles implementing @mosetta/ui's DockTab and DockTabRow.
import { DockTab, DockTabRow } from '@mosetta/ui';
import type { DockviewPanelApi } from 'dockview-react';
import type { DefaultDockLayout } from './dockLayoutController';

/** Per-panel handle scoped into a panel's DI container so content can name and annotate its tab. */
export class PanelTabHandle extends DockTab {
  constructor(
    private readonly panelApi: DockviewPanelApi,
    private readonly manager: DefaultDockLayout,
  ) {
    super();
  }

  get id(): string {
    return this.panelApi.id;
  }

  rename(title: string): void {
    this.panelApi.setTitle(title);
  }

  setMeta(meta: Record<string, unknown>): void {
    this.manager.mergeMeta(this.panelApi.id, meta);
  }

  onDidActivate(listener: () => void): () => void {
    const disposable = this.panelApi.onDidActiveChange((event) => {
      if (event.isActive) listener();
    });
    return () => disposable.dispose();
  }

  front(): boolean {
    return this.panelApi.isActive;
  }
}

/** Per-group tab-row handle scoped into header action controls ("open here", "new blank tab"). */
export class TabRowHandle extends DockTabRow {
  constructor(
    private readonly manager: DefaultDockLayout,
    private readonly groupId: string,
  ) {
    super();
  }

  openHere(id: string): void {
    this.manager.openInGroup(this.groupId, id);
  }

  openEmpty(): void {
    this.manager.openEmptyInGroup(this.groupId);
  }
}
