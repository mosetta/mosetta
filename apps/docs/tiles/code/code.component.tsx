/**
 * @doc Code block
 *
 * Syntax-highlighted code block with an optional filename header and one-click copy button.
 * Supports TypeScript, TSX, JSON, Bash, and SQL without external runtime dependencies and adapts
 * cleanly to both dark and light site themes.
 */

import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './code.styles.css';
import { CodeLabelFormatter, SyntaxHighlighter } from './codeCommon';
import type { ICodeSettings } from './codeCommon';

function CopyButton({ code }: { readonly code: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {
        // safe: clipboard write may be unavailable or denied in restricted contexts
      },
    );
  };
  return (
    <button type="button"
            className={`docs-code__copy${copied ? ' docs-code__copy--copied' : ''}`}
            onClick={copy}>
      {copied ? 'Copied ✓' : 'Copy'}
    </button>
  );
}

export default defineComponentSide<ICodeSettings>({
  Component() {
    const styler = useStyler();
    const { code, language, title } = useSettings<ICodeSettings>();
    const text = typeof code === 'string' ? code : '';
    const label = CodeLabelFormatter.format(language);
    const filename = typeof title === 'string' ? title.trim() : '';
    const tokens = useMemo(() => SyntaxHighlighter.tokenize(text, label), [text, label]);

    return (
      <figure {...styler.part('root')}
              className="dui-root docs-code">
        <figcaption className="docs-code__bar">
          <div className="docs-code__meta">
            {filename ? <span className="docs-code__title">{filename}</span> : null}
            {label ? <span className="docs-code__lang">{label}</span> : null}
          </div>
          <CopyButton code={text} />
        </figcaption>
        <pre className="docs-code__pre">
          <code>
            {tokens.map((token, idx) => (
              token.kind === 'plain'
                ? token.text
                : <span key={idx}
                        className={`docs-tok--${token.kind}`}>{token.text}</span>
            ))}
          </code>
        </pre>
      </figure>
    );
  },
  defaultSettings() {
    return { code: 'console.log(\'hello\');', language: 'ts' };
  },
});
