// Reusable error banner and copyable traceId chip for first-party Mosetta surfaces (NovaContour).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';

export interface ITraceIdChipProps {
  readonly traceId: string;
  readonly label?: string;
  readonly className?: string;
  readonly testId?: string;
}

export interface IErrorNoticeProps {
  readonly message: string;
  readonly traceId?: string | null;
  readonly className?: string;
  readonly testId?: string;
  readonly action?: ReactNode;
}

/** Extracts an optional correlation traceId from an Error, ServerAction error, or response details object. */
export function extractTraceId(caught: unknown): string | undefined {
  if (!caught || typeof caught !== 'object') return undefined;
  const obj = caught as { traceId?: unknown; details?: { traceId?: unknown } };
  if (typeof obj.traceId === 'string' && obj.traceId.trim()) return obj.traceId.trim();
  if (typeof obj.details?.traceId === 'string' && obj.details.traceId.trim()) return obj.details.traceId.trim();
  return undefined;
}

async function copyText(value: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // safe: clipboard permission denial falls through to false without throwing
  }
  return false;
}

/** Compact monospace error correlation ID badge with one-click clipboard copy. */
export function TraceIdChip({ traceId, label = 'Trace ID', className, testId }: ITraceIdChipProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = useCallback(() => {
    void copyText(traceId).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  }, [traceId]);

  return (
    <span className={`nc-trace-chip${className ? ` ${className}` : ''}`}
          data-test-id={testId ?? 'error-trace-chip'}
          data-trace-id={traceId}>
      <span className="nc-trace-chip__label">{label}</span>
      <code className="nc-trace-chip__value"
            data-test-id="error-trace-value">{traceId}</code>
      <button type="button"
              className="nc-trace-chip__copy"
              data-test-id="error-trace-copy"
              aria-label={`Copy ${label}`}
              onClick={handleCopy}>
        {copied ? 'Copied' : 'Copy ID'}
      </button>
    </span>
  );
}

/** Accessible alert banner pairing an error message with an optional one-click copyable traceId. */
export function ErrorNotice({ message, traceId, className, testId, action }: IErrorNoticeProps): ReactElement {
  const cleanTraceId = traceId?.trim() || undefined;
  return (
    <div className={`nc-error-notice${className ? ` ${className}` : ''}`}
         role="alert"
         data-test-id={testId ?? 'error-notice'}>
      <p className="nc-error-notice__message">{message}</p>
      {(cleanTraceId || action) ? (
        <div className="nc-error-notice__meta">
          {cleanTraceId ? <TraceIdChip traceId={cleanTraceId} /> : null}
          {action ?? null}
        </div>
      ) : null}
    </div>
  );
}
