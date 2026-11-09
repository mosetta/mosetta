/**
 * @doc Script
 *
 * An external script tag in the page's head — where a site's analytics goes (Plausible, Umami,
 * DataFast and the like). It holds the script's `https://` address and the tag's extra attributes,
 * draws nothing for a visitor and takes no children. Put one in the prefab every page places — the
 * site's page preset, a header or a footer — and every page carries the tag. Nothing of the script
 * itself travels through the page, only its address.
 */

/**
 * @topic Where the tag goes
 *
 * The block writes `<script src="…" defer>` into the head, not into the page's body: on the server
 * the tag ships inside `<head>`, in the browser the same write goes to `document.head`, keyed by
 * the address — two blocks naming one script write one tag. `defer` is always set. The attributes
 * are added as written, one `name=value` per line, the value as it is, without quotes; a line
 * whose name starts with `on` (an event handler), is `src` or is no plain attribute name is
 * dropped without a word.
 */

/**
 * @howto Add an analytics script
 *
 * Take the tag the service gives you: its `src` is the address, its `data-` attributes go into
 * `attributes`, one per line. For `<script defer data-domain="example.com"
 * src="https://plausible.io/js/script.js">`:
 *
 * ```json
 * { "src": "https://plausible.io/js/script.js", "attributes": "data-domain=example.com" }
 * ```
 *
 * A second attribute is a second line (`"data-domain=example.com\ndata-api=…"`). Publish the page
 * or prefab that holds the block and open the live site: the editor's preview never writes it.
 */

/**
 * @pitfall No inline code
 *
 * The block takes an address only: a snippet of JavaScript pasted into it, an `http://` address
 * or an empty one writes nothing, and the preview says "set an https:// address". A service that
 * hands you a few lines of inline code beside the tag — a configuration call — needs a script that
 * takes its configuration as tag attributes instead; the block cannot carry the lines.
 */

// An external script in the head — the site's analytics, placed once in the layout. It goes
// through the head channel: on the server the tag ships inside <head>, in the browser the same
// write upserts document.head by key. Only `src` scripts: no inline code travels through content.
import { defineComponentSide } from '@mosetta/react';
import { useAddToHead, useIsPreviewMode, useSettings } from '@mosetta/react';
import { IScriptSettings, parseAttributes } from './scriptCommon';
import './script.styles.css';

export default defineComponentSide<IScriptSettings>({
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
