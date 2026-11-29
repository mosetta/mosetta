import { TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import type { ReactElement } from 'react';

export interface ITimeRangeChipsProps {
  readonly draft: string;
  readonly activeTimeRange: string;
  readonly onApplyQuery: (nextQuery: string) => void;
}

const TIME_CHIPS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: '30m', label: 'last=30m' },
  { value: '1h', label: 'last=1h' },
  { value: '24h', label: 'last=24h' },
  { value: '7d', label: 'last=7d' },
  { value: '30d', label: 'last=30d' },
  { value: 'all', label: 'last=all' },
];

const QUICK_SNIPPETS: ReadonlyArray<{ readonly label: string; readonly apply: (q: string) => string }> = [
  { label: 'level=error', apply: (q) => TelemetryTimeRangeParser.appendQueryFilter(q, 'level', 'error') },
  { label: 'event=ssr.*', apply: (q) => TelemetryTimeRangeParser.appendQueryFilter(q, 'event', 'ssr.*') },
  { label: 'route=/product/*', apply: (q) => TelemetryTimeRangeParser.appendQueryFilter(q, 'route', '/product/*') },
  { label: 'duration>100ms', apply: (q) => (q.trim() ? `${q.trim()} duration>100ms` : 'duration>100ms') },
  { label: '| count by route', apply: (q) => `${q.split('|')[0].trim()} | count by route`.trim() },
  { label: '| count by time(5m)', apply: (q) => `${q.split('|')[0].trim()} | count by time(5m)`.trim() },
];

export function TimeRangeChips({
  draft,
  activeTimeRange,
  onApplyQuery,
}: ITimeRangeChipsProps): ReactElement {
  return (
    <div className="tel-bar__hints">
      <span>Time:</span>
      {TIME_CHIPS.map((chip) => {
        const isActive = activeTimeRange === chip.value;
        return (
          <button key={chip.value}
                  type="button"
                  className={`tel-chip tel-chip--time${isActive ? ' tel-chip--time-active' : ''}`}
                  data-test-id={`telemetry-time-${chip.value}`}
                  onClick={() => onApplyQuery(TelemetryTimeRangeParser.setQueryTimeRange(draft, chip.value))}>
            {chip.label}
          </button>
        );
      })}
      <span className="tel-bar__sep"
            aria-hidden="true">
        ·
      </span>
      <span>Try:</span>
      {QUICK_SNIPPETS.map((snippet) => (
        <button key={snippet.label}
                type="button"
                className="tel-chip"
                onClick={() => onApplyQuery(snippet.apply(draft))}>
          {snippet.label}
        </button>
      ))}
    </div>
  );
}
