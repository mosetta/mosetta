// Surface card for Workbench and console sections with optional header, actions, and footer.
import type { HTMLAttributes, ReactElement, ReactNode } from 'react';
import { ClassNames } from '../cn';

export type TSectionCardPadding = 'none' | 'sm' | 'md' | 'lg';
export type TSectionCardTone = 'default' | 'subtle' | 'danger';
export type TSectionCardElement = 'section' | 'article' | 'div';

export interface ISectionCardProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly footer?: ReactNode;
  readonly padding?: TSectionCardPadding;
  readonly tone?: TSectionCardTone;
  readonly as?: TSectionCardElement;
  readonly testId?: string;
}

/** Framed section surface with consistent NovaContour spacing, header row, and footer slot. */
export function SectionCard({
  title,
  description,
  actions,
  footer,
  padding = 'md',
  tone = 'default',
  as = 'section',
  testId,
  className,
  children,
  ...props
}: ISectionCardProps): ReactElement {
  const Container = as;
  const hasHeader = Boolean(title || description || actions);

  return (
    <Container className={ClassNames.join(
      'dui-section-card',
      tone !== 'default' && `dui-section-card--${tone}`,
      `dui-section-card--pad-${padding}`,
      className,
    )}
               data-test-id={testId}
               {...props}>
      {hasHeader ? (
        <div className="dui-section-card__header">
          {(title || description) ? (
            <div className="dui-section-card__heading">
              {title ? <h2 className="dui-section-card__title">{title}</h2> : null}
              {description ? <p className="dui-section-card__desc">{description}</p> : null}
            </div>
          ) : null}
          {actions ? <div className="dui-section-card__actions">{actions}</div> : null}
        </div>
      ) : null}
      {children ? <div className="dui-section-card__body">{children}</div> : null}
      {footer ? <div className="dui-section-card__footer">{footer}</div> : null}
    </Container>
  );
}
