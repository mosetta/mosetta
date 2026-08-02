import { defineComponentModule } from '@distrojs/react';
import { useAddToHead, useSettings } from '@distrojs/react/hooks';

interface IHeadMetaSettings {
  readonly content?: string;
}

// Writes a head tag DURING RENDER through the head channel: on the server the
// tag ships inside <head> (HeadTags), in the browser the SAME call upserts document.head by key —
// after hydration exactly one tag with this key must exist (replaced, not duplicated).
export default defineComponentModule<IHeadMetaSettings>({
  Component() {
    const { content } = useSettings<IHeadMetaSettings>();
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
