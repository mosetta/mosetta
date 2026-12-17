// Safe clipboard copy hook with fallback and timed copied state cleanup.
import { useCallback, useEffect, useRef, useState } from 'react';

export interface IClipboardApi {
  writeText(text: string): Promise<void>;
}

export interface IUseClipboardCopyOptions {
  readonly resetDelayMs?: number;
  readonly clipboard?: IClipboardApi | null;
  readonly doc?: Document | null;
}

export interface IClipboardCopyState {
  readonly copied: boolean;
  readonly error: boolean;
  readonly copy: (text: string) => Promise<boolean>;
  readonly reset: () => void;
}

function fallbackExecCopy(text: string, doc: Document | null): boolean {
  if (!doc || !doc.body || typeof doc.execCommand !== 'function') return false;
  const textarea = doc.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  doc.body.appendChild(textarea);
  textarea.select();
  try {
    return doc.execCommand('copy');
  } catch {
    // safe: execCommand failure returns false cleanly
    return false;
  } finally {
    textarea.remove();
  }
}

async function writeClipboardText(
  text: string,
  clipboard: IClipboardApi | null,
  doc: Document | null,
): Promise<boolean> {
  if (clipboard) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // fallback: permission denial falls back to execCommand when available
    }
  }
  return fallbackExecCopy(text, doc);
}

/**
 * Copies text to the clipboard with an automatic reset timer and a safe `execCommand` fallback
 * when `navigator.clipboard` is unavailable or denied.
 */
export function useClipboardCopy(options: IUseClipboardCopyOptions = {}): IClipboardCopyState {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const reset = useCallback((): void => {
    clearTimer();
    setCopied(false);
    setError(false);
  }, [clearTimer]);

  const copy = useCallback(async (text: string): Promise<boolean> => {
    const current = optionsRef.current;
    const clipboard = current.clipboard !== undefined
      ? current.clipboard
      : (typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null);
    const doc = current.doc !== undefined ? current.doc : (typeof document !== 'undefined' ? document : null);

    const ok = await writeClipboardText(text, clipboard, doc);
    clearTimer();
    setCopied(ok);
    setError(!ok);
    const delay = current.resetDelayMs ?? 1800;
    if (ok && delay > 0) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, delay);
    }
    return ok;
  }, [clearTimer]);

  return { copied, error, copy, reset };
}
