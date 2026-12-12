/**
 * @ui-surface workbench.host-fallback — Error fallback boundary when a studio tile fails to load
 * @ui-case workbench.host-fallback.error-display — Host fallback renders user-friendly failure notice with the caught error message in tooltip
 */
// What the editor shows in place of anything it HOSTED that failed to render — a block's preview
// in the palette, a settings form in the settings panel.
//
// A fallback FACET rather than a message hard-coded into a panel: what a host mounts renders
// through the ordinary tree renderer, so a module that throws is caught by the ordinary error
// boundary — which renders the page's fallback. Every synthetic page the editor mounts names this
// one, and what cannot render says so in the editor's words instead of the exception's.
import { defineFallbackSide } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { useError } from '@mosetta/react';
import '../content/workbenchScale.css';
import './hostFallback.css';
import { TooltipHost } from '../content/tooltips';

export default markInternalTile(defineFallbackSide({
  Component() {
    const error = useError();
    return (
      // the message is for a content manager; the exception itself is one hover away, for whoever
      // wrote the block
      <TooltipHost>
        <div className="host-fallback"
             data-host-failed
             data-tooltip={error?.message ?? ''}>
          Could not render this
        </div>
      </TooltipHost>
    );
  },
  defaultSettings() {
    return {};
  },
}));
