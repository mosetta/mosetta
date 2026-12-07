// Indeterminate top progress bar primitive for route transitions (NovaContour dark & light).
import type { ReactElement } from 'react';

export interface ITopProgressBarProps {
  readonly active: boolean;
  readonly label?: string;
  readonly testId?: string;
  readonly className?: string;
}

/** Accessible top-of-shell progress indicator supporting dark/light themes and reduced motion. */
export function TopProgressBar({ active, label = 'Loading', testId, className }: ITopProgressBarProps): ReactElement {
  return (
    <div className={`nc-progress${active ? ' nc-progress--active' : ''}${className ? ` ${className}` : ''}`}
         role="progressbar"
         aria-label={label}
         aria-busy={active || undefined}
         aria-hidden={!active || undefined}
         data-active={active ? 'true' : 'false'}
         data-test-id={testId}>
      <span className="nc-progress__bar" />
    </div>
  );
}
