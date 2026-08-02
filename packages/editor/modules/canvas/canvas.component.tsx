// Smart widget: the PREVIEW — an IFRAME onto the page's real path + ?previewToken.
// Full realm isolation by design (the user's constructor experience: shared modules + shared
// memory inevitably collide): the iframe runs the REAL bootstrap with its own System/react/DI/
// caches, and the same URL is shareable with other observers. Refresh = key bump on savedCount
// (autosave in treeView keeps the draft on disk close to the session).
import { defineComponentModule } from '@distrojs/react';
import { useIsPreviewMode } from '@distrojs/react/hooks';
import './canvas.css';
import { useEditingSession } from '../content/useEditingSession';

export default defineComponentModule({
  Component: () => {
    const { state } = useEditingSession();
    const preview = useIsPreviewMode();

    // inside a preview realm the canvas must NOT spawn another preview (iframe-in-iframe forever
    // when the workbench page previews itself)
    if (preview) {
      return <div className="canvas-view canvas-view__empty"
                  data-canvas-preview-stub>A preview inside a preview does not expand</div>;
    }
    if (!state.doc) {
      return <div className="canvas-view canvas-view__empty"
                  data-canvas-empty>The preview of the opened page will appear here</div>;
    }

    // previewToken: the token carries the revision identity; the PATH stays the
    // page's real pattern so modules inside the preview see an honest location
    const pattern = (state.doc as { pattern?: string }).pattern ?? '/';
    const src = `${pattern}?previewToken=${state.pageName}.${state.rev}`;
    return (
      // dock-panel-flush: opt-in to the dock's full-bleed panel contract (no padding around the iframe)
      <div className="canvas-view dock-panel-flush"
           data-canvas={state.pageName ?? undefined}>
        <iframe key={`${src}#${state.savedCount}`}
                className="canvas-view__frame"
                title={`preview: ${state.pageName} r${state.rev}`}
                data-preview-src={src}
                data-saved-count={state.savedCount}
                src={src} />
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
