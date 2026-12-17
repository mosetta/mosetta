// Semantic Badge and StatusPill primitives with tabular numerals (NovaContour .dui-badge).
import type { HTMLAttributes, ReactElement } from 'react';
import { ClassNames } from '../cn';

export type TBadgeTone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent';
export type TBadgeSize = 'sm' | 'md';

export interface IBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly tone?: TBadgeTone;
  readonly size?: TBadgeSize;
  readonly dot?: boolean;
  readonly mono?: boolean;
  readonly testId?: string;
}

export interface IStatusPillProps extends IBadgeProps {
  readonly dot?: boolean;
}

/** Compact pill badge with semantic NovaContour tones and tabular numerals. */
export function Badge({
  tone = 'neutral',
  size = 'md',
  dot = false,
  mono = false,
  testId,
  className,
  children,
  ...props
}: IBadgeProps): ReactElement {
  return (
    <span className={ClassNames.join(
      'dui-badge',
      `dui-badge--${tone}`,
      size === 'sm' && 'dui-badge--sm',
      mono && 'dui-badge--mono',
      className,
    )}
          data-tone={tone}
          data-test-id={testId}
          {...props}>
      {dot ? <span className="dui-badge__dot"
                   aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/** Status badge variant showing a leading status indicator dot by default. */
export function StatusPill({ dot = true, ...props }: IStatusPillProps): ReactElement {
  return <Badge dot={dot}
                {...props} />;
}
