// An external script in the head — the site's analytics, placed once in the layout. It goes
// through the head channel: on the server the tag ships inside <head>, in the browser the same
// write upserts document.head by key. Only `src` scripts: no inline code travels through content.
import { defineComponentModule } from '@distrojs/react';
import { useAddToHead, useIsPreviewMode, useSettings } from '@distrojs/react';
import { IScriptSettings, parseAttributes } from './scriptCommon';
import './script.styles.css';

export default defineComponentModule<IScriptSettings>({
  Component() {
    const { src, attributes } = useSettings<IScriptSettings>();
    const preview = useIsPreviewMode();
    const addToHead = useAddToHead();
    const ok = /^https:\/\//.test(src.trim());
    // keyed by address (idempotent: two blocks naming one script write one tag); never in the
    // editor's preview — the analytics would count every keystroke as a visit
    if (ok && !preview) addToHead(`script:${src.trim()}`, 'script', { src: src.trim(), defer: '', ...parseAttributes(attributes) });
    if (!preview) return null;
    return <div className="blog-script">{ok ? `script · ${src.trim()}` : 'script · set an https:// address'}</div>;
  },
  defaultSettings() {
    return { src: '', attributes: '' };
  },
});
