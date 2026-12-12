/**
 * @doc Dock
 *
 * A workspace of tabbed panels the reader can drag, resize, close and reopen — the layout of an
 * application rather than of a page. Its child blocks are the contents of the panels, and the
 * `panels` setting pairs each panel with the child that fills it, gives it a title and a side. The
 * reader's own arrangement rides in the address bar, so it survives a reload and travels in a
 * shared link. It fills the height of the window and needs at least 420px of width.
 */

/**
 * @topic Panels and children
 *
 * The children take no slots: they are a list of possible panel contents, and `panels` says which
 * child opens where on a first visit. The first `center` panel anchors the grid; every other panel
 * docks beside it — left, right or below — and a second panel on the same side splits that side
 * rather than becoming a tab, so both stay in view. A panel with `tabWith` joins another panel's
 * group as a tab behind it instead; one with `onDemand` is not opened at first and appears only
 * when something asks for it. `emptyChild` names the child shown when the last tab is closed and
 * inside every new blank tab; `tabActionsChild` the child shown at the right end of every row of
 * tabs — a "new tab" button, say. The editor's form sets only the parameter's name: the panels
 * are written in the settings.
 */

/**
 * @topic The reader's arrangement
 *
 * Moving, resizing, closing and opening panels changes the query parameter named by `storageKey`
 * in the address bar — never the page. A reader who returns, reloads or duplicates the tab gets the
 * arrangement back, and a link copied from the address bar carries it to another person. Closing
 * every panel removes the parameter, so the next visit starts from the first-visit layout again. A
 * tab that names a panel the dock no longer declares is dropped when the arrangement is restored.
 * In the editor's preview the dock neither reads nor writes the address: a previewed dock always
 * shows the first-visit layout.
 */

/**
 * @pitfall A tab behind another is not on screen
 *
 * Only the front tab of a group is rendered. Content that must stay in view while the reader works
 * in another panel belongs in a split of its own, not in a tab behind it — so `tabWith` is for
 * panels used one at a time.
 */

/**
 * @pitfall Two docks with one name
 *
 * Two docks on one page with the same `storageKey` write the same query parameter and overwrite
 * each other's arrangement. Give each its own name.
 */

// The unity-like docking node: authored children fill first-visit panels while runtime components
// may open by reference through the @mosetta/ui DockLayout DI contract. Arrangement persistence
// lives in the URL query parameter via DockQueryPersistence.
import { defineComponentSide, useDi, useSettings } from '@mosetta/react';
import { useChildEntries } from '@mosetta/react/internal';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DOCK_LAYOUT_TOKEN } from '@mosetta/ui';
import { ensureQueryParams } from '@mosetta/runtime/dom';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import { DockviewApi, DockviewReact, themeLight } from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import './dock.styles.css';
import { useEffect, useRef, useState } from 'react';
import {
  DOCK_ARRANGE_EVENT,
  DOCK_FOCUS_EVENT,
  IDockArrangeDetail,
  IDockFocusDetail,
  IDockSettings,
} from './dockCommon';
import { DockArrangementCodec } from './dockCodec';
import { DefaultDockLayout } from './dockLayoutController';
import { EmptyWatermark, PanelContent, TabRowActions } from './dockPanels';
import { DockQueryPersistence } from './dockQueryPersistence';

function useDockWindowEvents(manager: DefaultDockLayout): void {
  useEffect(() => {
    function onFocus(event: Event): void {
      const id = (event as CustomEvent<IDockFocusDetail>).detail?.slot;
      if (id) manager.open(id);
    }
    function onArrange(event: Event): void {
      const detail = (event as CustomEvent<IDockArrangeDetail>).detail;
      if (detail?.primary) {
        manager.arrange({ id: detail.primary }, (detail.companions ?? []).map((id) => ({ id })));
      }
    }
    window.addEventListener(DOCK_FOCUS_EVENT, onFocus);
    window.addEventListener(DOCK_ARRANGE_EVENT, onArrange);
    return () => {
      window.removeEventListener(DOCK_FOCUS_EVENT, onFocus);
      window.removeEventListener(DOCK_ARRANGE_EVENT, onArrange);
    };
  }, [manager]);
}

export default defineComponentSide<IDockSettings>({
  Component() {
    const settings = useSettings<IDockSettings>();
    const { storageKey, panels } = settings;
    const di = useDi(DI_CONTAINER_TOKEN);
    const entries = useChildEntries();
    // Register the layout controller on the first render so every panel finds it immediately.
    const [manager] = useState(() => new DefaultDockLayout());
    if (!di.hasByToken(DOCK_LAYOUT_TOKEN)) di.registerValueOfToken(DOCK_LAYOUT_TOKEN, manager);

    const persistenceRef = useRef<DockQueryPersistence | null>(null);
    useEffect(() => {
      persistenceRef.current?.resume();
      return () => persistenceRef.current?.suspend();
    }, []);

    useEffect(() => {
      const refs = new Map<string, string>();
      for (const panel of panels) {
        const entry = entries.find((item) => DockArrangementCodec.localIdOf(item.node.id) === panel.child);
        if (entry) refs.set(panel.id, entry.node.reference);
      }
      manager.declareRefs(refs);
    }, [entries, panels, manager]);

    useDockWindowEvents(manager);

    function handleReady({ api }: { api: DockviewApi }): void {
      manager.attach(api, settings);
      // Preview realms neither restore nor write query parameters to preserve preview token URLs.
      const preview = di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null;
      const query = preview ? null : ensureQueryParams(di);
      persistenceRef.current?.dispose();
      const persistence = new DockQueryPersistence({
        query,
        storageKey,
        panels,
        emptyChild: settings.emptyChild,
      });
      persistenceRef.current = persistence;
      persistence.attach(api, () => manager.notifyChanged());
    }

    return (
      <div className="dock-host">
        <DockviewReact theme={themeLight}
                       components={{ content: PanelContent }}
                       rightHeaderActionsComponent={TabRowActions}
                       watermarkComponent={EmptyWatermark}
                       onReady={handleReady} />
      </div>
    );
  },
  defaultSettings() {
    return { storageKey: 'workbench', panels: [] };
  },
});
