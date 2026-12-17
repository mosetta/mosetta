// Centered empty-state panel with optional icon, heading, description, and CTA slot.
import type { ReactElement, ReactNode } from 'react';
import { ClassNames } from '../cn';

export interface IEmptyStateProps {
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  readonly compact?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

/** Calm empty-state card used when a list, table, or workspace section has no items yet. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
  testId,
}: IEmptyStateProps): ReactElement {
  return (
    <section className={ClassNames.join(
      'dui-empty-state',
      compact && 'dui-empty-state--compact',
      className,
    )}
             data-test-id={testId}>
      {icon ? (
        <div className="dui-empty-state__icon"
             aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <h2 className="dui-empty-state__title">{title}</h2>
      {description ? <p className="dui-empty-state__desc">{description}</p> : null}
      {action ? <div className="dui-empty-state__action">{action}</div> : null}
    </section>
  );
}
