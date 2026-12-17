// Accessible icon-only action button (NovaContour .dui-icon-btn).
import { forwardRef, type ButtonHTMLAttributes, type ReactElement } from 'react';
import { ClassNames } from '../cn';

export type TIconButtonVariant = 'ghost' | 'outline' | 'subtle' | 'danger';
export type TIconButtonSize = 'sm' | 'md' | 'lg';

export interface IIconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Required accessible name announced to screen readers. */
  readonly 'aria-label': string;
  readonly variant?: TIconButtonVariant;
  readonly size?: TIconButtonSize;
  readonly active?: boolean;
  /** Optional platform tooltip text written to `data-tooltip`. */
  readonly tooltip?: string;
  readonly testId?: string;
}

/** Square icon button with required aria-label and NovaContour variants. */
export const IconButton = forwardRef<HTMLButtonElement, IIconButtonProps>(function IconButton(
  {
    variant = 'ghost',
    size = 'md',
    active = false,
    tooltip,
    testId,
    className,
    type,
    children,
    ...props
  },
  ref,
): ReactElement {
  return (
    <button ref={ref}
            type={type ?? 'button'}
            className={ClassNames.join(
              'dui-icon-btn',
              `dui-icon-btn--${variant}`,
              `dui-icon-btn--${size}`,
              active && 'dui-icon-btn--active',
              className,
            )}
            data-active={active ? 'true' : undefined}
            data-tooltip={tooltip}
            data-test-id={testId}
            {...props}>
      {children}
    </button>
  );
});
