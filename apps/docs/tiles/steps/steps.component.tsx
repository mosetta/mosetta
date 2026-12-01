/**
 * @doc Numbered steps tile
 *
 * Renders sequential Fumadocs-style instructions with numbered badges and a subtle vertical
 * timeline line. Authored via fenced `steps` blocks in guides or `@doc` comments.
 */

import { useMemo } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/inline.css';
import './steps.styles.css';
import { STEPS_DEFAULTS, StepsCodec } from './stepsCommon';
import type { IStepsSettings } from './stepsCommon';

export default defineComponentSide<IStepsSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IStepsSettings>();
    const items = useMemo(() => StepsCodec.parse(s.itemsJson), [s.itemsJson]);
    if (!items.length) return null;

    return (
      <ol {...styler.part('root')}
          className="dui-root docs-steps">
        {items.map((step, idx) => (
          <li key={`${idx}-${step.title}`}
              className="docs-steps__item">
            <span className="docs-steps__num">{idx + 1}</span>
            <div className="docs-steps__content">
              <h4 className="docs-steps__title"><Inline text={step.title} /></h4>
              {step.body ? <p className="docs-steps__body"><Inline text={step.body} /></p> : null}
            </div>
          </li>
        ))}
      </ol>
    );
  },
  defaultSettings() {
    return STEPS_DEFAULTS;
  },
});
