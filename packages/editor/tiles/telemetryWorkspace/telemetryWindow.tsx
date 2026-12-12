import { TELEMETRY_HEALTH_WINDOWS } from '@mosetta/telemetry/query';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { ReactElement } from 'react';
import { windowOf, type TWorkspaceWindow } from './telemetryWorkspaceModel';

const FULL_DETAIL_WINDOWS = new Set(TELEMETRY_HEALTH_WINDOWS.slice(0, 5));
const WINDOW_OPTIONS = TELEMETRY_HEALTH_WINDOWS.map((value) => ({
  value, label: `${value}\u00A0· ${FULL_DETAIL_WINDOWS.has(value) ? 'Full detail' : 'Trends'}`,
}));

export function TelemetryWindow({ value, onChange, recentOnly }: {
  readonly value: TWorkspaceWindow;
  readonly onChange: (value: TWorkspaceWindow) => void;
  readonly recentOnly?: boolean;
}): ReactElement {
  return (
    <div className="tel-workspace__window">
      <Select value={value}
              ariaLabel="Telemetry time window"
              testId="telemetry-window"
              options={recentOnly ? WINDOW_OPTIONS.slice(0, 4) : WINDOW_OPTIONS}
              onChange={(next) => onChange(windowOf(next))} />
      <span className="tel-badge tel-badge--client"
            data-test-id="telemetry-retention-badge">
        {FULL_DETAIL_WINDOWS.has(value) ? 'Full detail' : 'Trends'}
      </span>
    </div>
  );
}
