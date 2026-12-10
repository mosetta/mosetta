import type { ITelemetryEvent } from '@mosetta/telemetry';
import { TraceIdChip } from '@mosetta/ui';
import '@mosetta/ui/error-notice.css';
import { useState, type ReactElement } from 'react';

export interface ITelemetryEventDetailProps {
  readonly event: ITelemetryEvent;
}

function statusLabel(status: string): string {
  if (status === 'ok') return 'Source mapped';
  if (status === 'partial') return 'Partially mapped';
  if (status === 'invalid_map') return 'Invalid source map (raw fallback)';
  return 'Source map unavailable (raw fallback)';
}

function StackSourceContext({ lines }: { readonly lines: readonly NonNullable<NonNullable<ITelemetryEvent['symbolicated']>['sourceContext']>[number][] }): ReactElement {
  return (
    <div className="tel-source-ctx"
         data-test-id="telemetry-source-context">
      {lines.map((line) => (
        <div key={line.line}
             className={`tel-source-ctx__line${line.highlight ? ' tel-source-ctx__line--hit' : ''}`}>
          <span className="tel-source-ctx__num">{line.line}</span>
          <code className="tel-source-ctx__code">{line.text}</code>
        </div>
      ))}
    </div>
  );
}

function formatTopLocation(sym: ITelemetryEvent['symbolicated']): string {
  if (!sym?.topFile) return '';
  const suffix = sym.topFunction ? ` (${sym.topFunction})` : '';
  return `${sym.topFile}:${sym.topLine}:${sym.topCol}${suffix}`;
}

function TelemetryStackHeader(props: {
  readonly sym: ITelemetryEvent['symbolicated'];
  readonly canToggle: boolean;
  readonly mode: 'source' | 'raw';
  readonly onToggle: () => void;
}): ReactElement {
  const { sym, canToggle, mode, onToggle } = props;
  const topLoc = formatTopLocation(sym);
  return (
    <div className="tel-stack__head">
      <div className="tel-stack__meta">
        {topLoc ? (
          <code className="tel-stack__loc"
                data-test-id="telemetry-stack-top">{topLoc}</code>
        ) : null}
        {sym ? (
          <span className={`tel-badge${sym.status === 'ok' ? '' : ' tel-badge--warn'}`}
                data-test-id="telemetry-stack-status">
            {statusLabel(sym.status)}
          </span>
        ) : null}
      </div>
      {canToggle ? (
        <div className="tel-stack__toggle"
             role="group"
             aria-label="Stack view">
          <button type="button"
                  className={`tel-btn${mode === 'source' ? ' tel-btn--active' : ''}`}
                  data-test-id="telemetry-stack-toggle"
                  data-mode={mode}
                  onClick={onToggle}>
            {mode === 'source' ? 'Show raw stack' : 'Show source stack'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function TelemetryStackSection(props: {
  readonly rawStack: string;
  readonly sym: ITelemetryEvent['symbolicated'];
}): ReactElement {
  const { rawStack, sym } = props;
  const hasResolved = Boolean(sym && (sym.status === 'ok' || sym.status === 'partial') && sym.resolvedStack);
  const [mode, setMode] = useState<'source' | 'raw'>(hasResolved ? 'source' : 'raw');
  const showSource = mode === 'source' && hasResolved;
  const displayedStack = showSource && sym ? sym.resolvedStack : rawStack;
  const sourceLines = showSource ? sym?.sourceContext : undefined;

  return (
    <div className="tel-stack"
         data-test-id="telemetry-stack-section">
      <TelemetryStackHeader sym={sym}
                            canToggle={Boolean(rawStack && hasResolved)}
                            mode={mode}
                            onToggle={() => setMode((prev) => (prev === 'source' ? 'raw' : 'source'))} />
      {sourceLines && sourceLines.length > 0 ? <StackSourceContext lines={sourceLines} /> : null}
      <pre className="tel-stack__pre"
           data-test-id="telemetry-stack-pre">{displayedStack}</pre>
    </div>
  );
}

/** Expanded telemetry event inspector with Source/Raw stack toggle, 3-5 line code context, and copyable traceId. */
export function TelemetryEventDetail({ event }: ITelemetryEventDetailProps): ReactElement {
  const rawStack = typeof event.attrs.stack === 'string' ? event.attrs.stack : '';
  return (
    <div className="tel-detail__body"
         data-test-id="telemetry-event-detail">
      {event.traceId ? (
        <div className="tel-detail__bar">
          <TraceIdChip traceId={event.traceId} />
        </div>
      ) : null}
      {(rawStack || event.symbolicated) ? (
        <TelemetryStackSection rawStack={rawStack}
                               sym={event.symbolicated} />
      ) : null}
      <pre className="tel-detail__json">{JSON.stringify(event, null, 2)}</pre>
    </div>
  );
}
