/**
 * @doc Code block
 *
 * Lines of code shown as they are written: indentation kept, a monospace font, scrolling sideways
 * when a line is longer than the page is wide. Nothing in the code is read as inline marks — a
 * `**` stays two stars. `language` is a short label above the code (`ts`, `bash`); a button beside
 * it copies the code.
 */

/**
 * @howto Show a command to run
 *
 * Put the command alone in `code` and `bash` in `language`; one command a block reads best, so a
 * reader copies exactly the line they need.
 */

// The documentation site's code sample: a figure with a bar (the language, a copy button) over the
// code itself. The colours are the theme's, so it follows the site's light and dark themes.
import { useState } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './code.styles.css';
import { CodeLabelFormatter } from './codeCommon';
import type { ICodeSettings } from './codeCommon';

/** the copy button: says "Copied" for a moment once the code is on the clipboard */
function CopyButton({ code }: { readonly code: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {
        // fallback: clipboard write may be unavailable or denied in restricted contexts
      },
    );
  };
  return (
    <button type="button"
            className="docs-code__copy"
            onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
  );
}

export default defineComponentSide<ICodeSettings>({
  Component() {
    const styler = useStyler();
    const { code, language } = useSettings<ICodeSettings>();
    const text = typeof code === 'string' ? code : '';
    const label = CodeLabelFormatter.format(language);
    return (
      <figure {...styler.part('root')}
              className="dui-root docs-code">
        <figcaption className="docs-code__bar">
          {label ? <span>{label}</span> : null}
          <CopyButton code={text} />
        </figcaption>
        <pre className="docs-code__pre"><code>{text}</code></pre>
      </figure>
    );
  },
  defaultSettings() {
    return { code: 'console.log(\'hello\');', language: 'ts' };
  },
});
