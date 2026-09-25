import { defineComponentModule } from '@distrojs/react';
import { useAddToHead, useSettings, useShippedSettings } from '@distrojs/react';

interface IHeadMetaSettings {
  readonly content?: string;
  /** stored in the document, never read by the render — so it need not ship */
  readonly note?: string;
}

// Writes a head tag DURING RENDER through the head channel: on the server the
// tag ships inside <head> (HeadTags), in the browser the SAME call upserts document.head by key —
// after hydration exactly one tag with this key must exist (replaced, not duplicated).
export default defineComponentModule<IHeadMetaSettings>({
  Component() {
    const { content } = useSettings<IHeadMetaSettings>();
    // only what the render reads travels to the browser (pinned by ssrRender)
    useShippedSettings<IHeadMetaSettings>(({ note, ...rest }) => (void note, rest));
    const addToHead = useAddToHead();
    addToHead('headmeta-demo', 'meta', { name: 'headmeta-demo', content: content ?? 'none' });
    // a write under a RESERVED framework key must be ignored (+warn) — it would clobber the
    // shipped action cache (pinned by ssrRender/ssrHydrate: no 'evil-meta' ever appears)
    addToHead('distro-action-cache', 'meta', { name: 'evil-meta', content: 'clobber' });
    return <div className="headmeta-box">meta:{content ?? 'none'}</div>;
  },
  defaultSettings() {
    return { content: 'demo-content' };
  },
});
