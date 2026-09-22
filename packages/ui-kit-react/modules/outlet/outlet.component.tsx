// The OUTLET of a layout: where the page's own blocks land when the layout wraps a page. On the
// layout page itself it has no children of its own — under preview it shows where the page will
// go, in production it renders exactly the children it was given.
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useIsPreviewMode } from '@distrojs/react';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import './outlet.styles.css';

export default defineComponentModule<Record<string, never>>({
  Component() {
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <div className="dui-root ui-outlet"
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
