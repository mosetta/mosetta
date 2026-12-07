// Compact one-click icon button for switching between NovaContour dark and light UI themes.
import type { ReactElement } from 'react';
import { ClassNames } from '../cn';
import type { TPlatformTheme } from '../theme';

export interface IThemeToggleProps {
  readonly theme: TPlatformTheme;
  readonly onToggle: () => void;
  readonly className?: string;
  readonly testId?: string;
  readonly tooltip?: string;
}

function SunIcon(): ReactElement {
  return (
    <svg viewBox="0 0 16 16"
         width={15}
         height={15}
         aria-hidden="true">
      <circle cx="8"
              cy="8"
              r="3"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5" />
      <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round" />
    </svg>
  );
}

function MoonIcon(): ReactElement {
  return (
    <svg viewBox="0 0 16 16"
         width={15}
         height={15}
         aria-hidden="true">
      <path d="M13.2 9.8A5.4 5.4 0 0 1 6.2 2.8a5.6 5.6 0 1 0 7 7Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round" />
    </svg>
  );
}

export function ThemeToggle({
  theme,
  onToggle,
  className,
  testId = 'theme-toggle',
  tooltip,
}: IThemeToggleProps): ReactElement {
  const isLight = theme === 'light';
  const label = isLight ? 'Switch to dark theme' : 'Switch to light theme';
  return (
    <button type="button"
            className={ClassNames.join('nc-theme-toggle', className)}
            data-test-id={testId}
            data-theme-value={theme}
            aria-label={label}
            aria-pressed={isLight}
            data-tooltip={tooltip ?? label}
            onClick={onToggle}>
      {isLight ? <MoonIcon /> : <SunIcon />}
    </button>
  );
}
