/**
 * @doc Callout box
 *
 * Highlights a key architectural takeaway, tip, note, or honest trade-off inside a documentation
 * guide. Supports inline marks (`**bold**`, `*italic*`, `` `code` ``, `[links](url)`) and adapts
 * automatically to light and dark site themes.
 */

/**
 * @howto Highlight an optimal-path insight
 *
 * Set `tone` to `why`, give a concise `title`, and explain in one or two sentences why a design
 * decision saves time, effort, or maintenance cost.
 */

import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/inline.css';
import './callout.styles.css';
import { CALLOUT_LABELS } from './calloutCommon';
import type { ICalloutSettings, TCalloutTone } from './calloutCommon';

function normalizeTone(value: unknown): TCalloutTone {
  return value === 'why' || value === 'tip' || value === 'note' || value === 'warning' ? value : 'note';
}

export default defineComponentSide<ICalloutSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<ICalloutSettings>();
    const tone = normalizeTone(s.tone);
    const heading = typeof s.title === 'string' && s.title.trim() ? s.title : CALLOUT_LABELS[tone];
    const body = typeof s.text === 'string' ? s.text : '';
    return (
      <aside {...styler.part('root')}
             className={`dui-root docs-callout docs-callout--${tone}`}>
        <div className="docs-callout__head">
          <span className="docs-callout__pip"
                aria-hidden="true" />
          <strong className="docs-callout__title"><Inline text={heading} /></strong>
        </div>
        {body ? <p className="docs-callout__text"><Inline text={body} /></p> : null}
      </aside>
    );
  },
  bindable: { title: 'text', text: 'text' },
  defaultSettings() {
    return {
      tone: 'why',
      title: 'Why this matters',
      text: 'Autonomous tiles keep Day-1 speed without locking you into a Day-100 monolith.',
    };
  },
});
