// One-click clipboard copy button with built-in "Copied!" confirmation and safe DOM fallback.
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { ClassNames } from '../cn';

export type TCopyButtonSize = 'sm' | 'md';
export type TCopyButtonVariant = 'outline' | 'ghost' | 'subtle';

export interface ICopyButtonProps {
  readonly value: string;
  readonly label?: string;
  readonly copiedLabel?: string;
  readonly ariaLabel?: string;
  readonly tooltip?: string;
  readonly iconOnly?: boolean;
  readonly size?: TCopyButtonSize;
  readonly variant?: TCopyButtonVariant;
  readonly timeoutMs?: number;
  readonly disabled?: boolean;
  readonly onCopy?: (ok: boolean) => void;
  /** Optional clipboard writer override for tests or custom host adapters. */
  readonly writeText?: (text: string) => Promise<void>;
  readonly className?: string;
  readonly testId?: string;
}

function fallbackExecCopy(value: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    // safe: legacy execCommand can throw in locked-down sandboxes
    return false;
  } finally {
    textarea.remove();
  }
}

async function performCopy(value: string, writeText?: (text: string) => Promise<void>): Promise<boolean> {
  if (writeText) {
    try {
      await writeText(value);
      return true;
    } catch {
      // safe: custom clipboard writer failure falls back cleanly to false
      return false;
    }
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // safe: clipboard permission denial falls back to execCommand copy
  }
  return fallbackExecCopy(value);
}

function CopyIcon({ copied }: { readonly copied: boolean }): ReactElement {
  if (copied) {
    return (
      <svg className="dui-copy-btn__icon"
           viewBox="0 0 16 16"
           fill="none"
           aria-hidden="true">
        <path d="M3.25 8.25L6.5 11.5L13 4.75"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg className="dui-copy-btn__icon"
         viewBox="0 0 16 16"
         fill="none"
         aria-hidden="true">
      <rect x="5.5"
            y="5.5"
            width="8"
            height="8"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.4" />
      <path d="M10.5 5.5V3.75C10.5 3.06 9.94 2.5 9.25 2.5H3.75C3.06 2.5 2.5 3.06 2.5 3.75V9.25C2.5 9.94 3.06 10.5 3.75 10.5H5.5"
            stroke="currentColor"
            strokeWidth="1.4" />
    </svg>
  );
}

function copyButtonClassName(opts: {
  readonly size: TCopyButtonSize;
  readonly variant: TCopyButtonVariant;
  readonly iconOnly: boolean;
  readonly copied: boolean;
  readonly className?: string;
}): string {
  return ClassNames.join(
    'dui-copy-btn',
    opts.size === 'md' && 'dui-copy-btn--md',
    opts.variant !== 'outline' && `dui-copy-btn--${opts.variant}`,
    opts.iconOnly && 'dui-copy-btn--icon',
    opts.copied && 'dui-copy-btn--copied',
    opts.className,
  );
}

/** Button that copies text to the clipboard and announces a transient "Copied!" state. */
export function CopyButton({
  value,
  label = 'Copy',
  copiedLabel = 'Copied!',
  ariaLabel,
  tooltip,
  iconOnly = false,
  size = 'sm',
  variant = 'outline',
  timeoutMs = 1800,
  disabled = false,
  onCopy,
  writeText,
  className,
  testId,
}: ICopyButtonProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const handleClick = useCallback((): void => {
    if (disabled) return;
    void performCopy(value, writeText).then((ok) => {
      onCopy?.(ok);
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), timeoutMs);
    });
  }, [disabled, value, writeText, onCopy, timeoutMs]);

  const currentLabel = copied ? copiedLabel : label;

  return (
    <button type="button"
            className={copyButtonClassName({ size, variant, iconOnly, copied, className })}
            aria-label={ariaLabel ?? currentLabel}
            disabled={disabled}
            data-copied={copied ? 'true' : 'false'}
            data-tooltip={tooltip}
            data-test-id={testId}
            onClick={handleClick}>
      <CopyIcon copied={copied} />
      {!iconOnly ? <span>{currentLabel}</span> : null}
      <span className="dui-copy-btn__sr"
            role="status"
            aria-live="polite">
        {copied ? copiedLabel : ''}
      </span>
    </button>
  );
}
