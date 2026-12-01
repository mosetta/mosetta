/**
 * @doc Code tabs tile
 *
 * Interactive Fumadocs-style tab switcher for multi-tool commands (`npm`, `pnpm`, `bun`) or
 * side-by-side code alternatives with syntax highlighting and one-click copy.
 */

import { useMemo, useState } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import '../code/code.styles.css';
import './tabs.styles.css';
import { SyntaxHighlighter } from '../code/codeCommon';
import { TABS_DEFAULTS, TabsCodec } from './tabsCommon';
import type { ITabsSettings } from './tabsCommon';

export default defineComponentSide<ITabsSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<ITabsSettings>();
    const items = useMemo(() => TabsCodec.parse(s.itemsJson), [s.itemsJson]);
    const [activeIdx, setActiveIdx] = useState(0);
    const [copied, setCopied] = useState(false);

    const active = items[activeIdx] ?? items[0];
    const tokens = useMemo(
      () => (active ? SyntaxHighlighter.tokenize(active.code, active.language || 'bash') : []),
      [active],
    );

    const copy = (): void => {
      if (!active) return;
      void navigator.clipboard?.writeText(active.code).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
        () => {
          // safe: clipboard write may be unavailable
        },
      );
    };

    if (!active) return null;

    return (
      <div {...styler.part('root')}
           className="dui-root docs-tabs">
        <div className="docs-tabs__bar">
          <div className="docs-tabs__list"
               role="tablist">
            {items.map((item, idx) => (
              <button key={item.label}
                      type="button"
                      role="tab"
                      aria-selected={idx === activeIdx}
                      className="docs-tabs__btn"
                      onClick={() => setActiveIdx(idx)}>
                {item.label}
              </button>
            ))}
          </div>
          <button type="button"
                  className="docs-tabs__copy"
                  onClick={copy}>
            {copied ? 'Copied ✓' : 'Copy'}
          </button>
        </div>
        <pre className="docs-tabs__pre">
          <code>
            {tokens.map((token, idx) => (
              token.kind === 'plain'
                ? token.text
                : <span key={idx}
                        className={`docs-tok--${token.kind}`}>{token.text}</span>
            ))}
          </code>
        </pre>
      </div>
    );
  },
  defaultSettings() {
    return TABS_DEFAULTS;
  },
});
