/**
 * @doc Demo stateful counter tile
 *
 * Demonstrates how an interactive Mosetta tile encapsulates its own client state, event handlers,
 * and scoped styling while remaining fully configurable via typed blueprint settings.
 */

import { useState } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './demoCounter.styles.css';
import { DEMO_COUNTER_DEFAULTS } from './demoCounterCommon';
import type { IDemoCounterSettings } from './demoCounterCommon';

export default defineComponentSide<IDemoCounterSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IDemoCounterSettings>();
    const start = Number.isFinite(s.initialCount) ? s.initialCount : DEMO_COUNTER_DEFAULTS.initialCount;
    const step = Number.isFinite(s.step) && s.step > 0 ? s.step : DEMO_COUNTER_DEFAULTS.step;
    const [delta, setDelta] = useState(0);
    const [history, setHistory] = useState<readonly string[]>([]);
    const current = start + delta;

    const apply = (diff: number, label: string): void => {
      setDelta((prev) => prev + diff);
      setHistory((prev) => [...prev.slice(-3), `${label}\u00A0→ ${current + diff}`]);
    };

    const reset = (): void => {
      setDelta(0);
      setHistory([]);
    };

    return (
      <div {...styler.part('root')}
           className="dui-root docs-demo-counter">
        <div className="docs-demo-counter__row">
          <h4 className="docs-demo-counter__title">{s.title || DEMO_COUNTER_DEFAULTS.title}</h4>
          <span className="docs-demo-counter__pill">step ±{step}</span>
        </div>
        <div className="docs-demo-counter__row">
          <div className="docs-demo-counter__value">
            <span className="docs-demo-counter__num">{current}</span>
            <span className="docs-demo-counter__unit">{s.unit || DEMO_COUNTER_DEFAULTS.unit}</span>
          </div>
          <div className="docs-demo-counter__controls">
            <button type="button"
                    className="docs-demo-counter__btn"
                    onClick={() => apply(-step, `-${step}`)}>
              −{step}
            </button>
            <button type="button"
                    className="docs-demo-counter__btn docs-demo-counter__btn--primary"
                    onClick={() => apply(step, `+${step}`)}>
              +{step}
            </button>
            <button type="button"
                    className="docs-demo-counter__btn"
                    onClick={reset}>
              Reset
            </button>
          </div>
        </div>
        <p className="docs-demo-counter__log">
          {history.length > 0 ? `Recent state transitions: ${history.join('\u00A0· ')}` : 'Click + or − to mutate local tile state without affecting neighboring tiles.'}
        </p>
      </div>
    );
  },
  bindable: { title: 'text', unit: 'text' },
  defaultSettings() {
    return DEMO_COUNTER_DEFAULTS;
  },
});
