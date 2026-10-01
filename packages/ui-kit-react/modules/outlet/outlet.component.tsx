// The OUTLET of a prefab: where the page's own blocks land when the prefab wraps a page. It renders
// no box of its own (`display: contents`) — the page's blocks lay out as if it were not there, as
// children of whatever holds the outlet. In the prefab itself it has no children: under preview a
// hint of its own shows where the page will go.
import { defineComponentModule } from '@mosetta/react';
import { useChildren, useIsPreviewMode } from '@mosetta/react';
import './outlet.styles.css';

export default defineComponentModule<Record<string, never>>({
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
