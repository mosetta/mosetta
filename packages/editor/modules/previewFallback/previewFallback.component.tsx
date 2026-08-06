// What the editor shows in place of a preview that failed to render.
//
// A fallback FACET rather than a message hard-coded into the palette: the preview renders through
// the ordinary tree renderer, so a module that throws is caught by the ordinary error boundary —
// which renders the page's fallback. The palette's synthetic preview page names this one, and a
// block that cannot render says so in the editor's words instead of the exception's.
import { defineFallbackModule } from '@distrojs/react';
import { useError } from '@distrojs/react/hooks';
import './previewFallback.css';

export default defineFallbackModule({
  Component() {
    const error = useError();
    return (
      // the message is for a content manager; the exception itself is one hover away, for whoever
      // wrote the block
      <div className="preview-fallback"
           data-preview-failed
           title={error?.message ?? ''}>
        Could not render this preview
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
