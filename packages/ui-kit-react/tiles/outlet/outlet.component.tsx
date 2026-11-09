/**
 * @doc Outlet
 *
 * In a prefab that frames pages — a header and a footer around the content, the site's theme
 * around everything — the outlet is where each page's own blocks go. The prefab holds the frame
 * and one outlet; a page placed in that frame renders its blocks at the outlet's position. It has
 * no settings, draws no box of its own, and in the prefab holds no children.
 */

/**
 * @topic Inside a prefab
 *
 * When a prefab with an outlet wraps a page, the page's blocks become the outlet's children. They
 * lay out as if the outlet were not there, as direct children of whatever block holds it: put the
 * outlet inside a {@link section} or a {@link stack} to give the page body that block's column or
 * spacing. The first outlet in the prefab, in document order, takes the page; a second one stays
 * empty.
 */

/**
 * @topic In the editor
 *
 * Editing the prefab itself, the author sees a dashed "Page body goes here" box where the outlet
 * stands, since no page fills it there. On a published page nothing of the outlet is visible, and
 * an outlet that holds nothing renders nothing at all.
 */

// The OUTLET of a prefab: where the page's own blocks land when the prefab wraps a page. It renders
// no box of its own (`display: contents`) — the page's blocks lay out as if it were not there, as
// children of whatever holds the outlet. In the prefab itself it has no children: under preview a
// hint of its own shows where the page will go.
import { defineComponentSide } from '@mosetta/react';
import { useChildren, useIsPreviewMode } from '@mosetta/react';
import './outlet.styles.css';

export default defineComponentSide<Record<string, never>>({
  Component() {
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <div className="ui-outlet"
           data-outlet-empty={preview && empty ? '' : undefined}>
        {children}
        {preview && empty ? <div className="ui-outlet__hint">Page body goes here</div> : null}
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
