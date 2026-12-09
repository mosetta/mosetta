// THE UPDATER: the framework itself, as a block. It draws nothing; what it brings is its graph —
// the framework's packages at the version it was built with. A page runs one copy of each of them,
// the highest any of its blocks names (the server's alignment): placed on a page, the updater lifts
// every block there to its framework. Released with the framework, at the framework's version.
import { defineComponentSide, PALETTE_PREVIEW, usePreviewType } from '@mosetta/react';
import './updater.styles.css';

function UpdaterPreviewCard() {
  return (
    <div className="fw-updater-preview">
      <div className="fw-updater-preview__title">Framework Updater</div>
      <p className="fw-updater-preview__desc">
        Aligns every block on this page to this framework version. Draws nothing on the live page.
      </p>
    </div>
  );
}

export default defineComponentSide({
  Component() {
    return usePreviewType() === PALETTE_PREVIEW ? <UpdaterPreviewCard /> : null;
  },
  defaultSettings() {
    return {};
  },
});
