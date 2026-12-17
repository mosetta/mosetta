// Structured screen heading with description, action slot, and optional HelpPopover integration.
import type { ReactElement, ReactNode } from 'react';
import { ClassNames } from '../cn';
import { HelpPopover, type IHelpPopoverProps } from './helpPopover';

export type TPageHeaderHeadingLevel = 'h1' | 'h2';

export interface IPageHeaderProps {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly meta?: ReactNode;
  readonly back?: ReactNode;
  readonly help?: IHelpPopoverProps;
  readonly as?: TPageHeaderHeadingLevel;
  readonly className?: string;
  readonly testId?: string;
}

/** Top-of-screen header pairing title, optional HelpPopover, metadata, description, and actions. */
export function PageHeader({
  title,
  description,
  actions,
  meta,
  back,
  help,
  as = 'h1',
  className,
  testId,
}: IPageHeaderProps): ReactElement {
  const HeadingTag = as;

  return (
    <header className={ClassNames.join('dui-page-header', className)}
            data-test-id={testId}>
      {back ? <div className="dui-page-header__back">{back}</div> : null}
      <div className="dui-page-header__row">
        <div className="dui-page-header__main">
          <div className="dui-page-header__title-row">
            <HeadingTag className={ClassNames.join(
              'dui-page-header__title',
              as === 'h2' && 'dui-page-header__title--h2',
            )}>
              {title}
            </HeadingTag>
            {help ? <HelpPopover {...help} /> : null}
            {meta ? <div className="dui-page-header__meta">{meta}</div> : null}
          </div>
          {description ? <p className="dui-page-header__desc">{description}</p> : null}
        </div>
        {actions ? <div className="dui-page-header__actions">{actions}</div> : null}
      </div>
    </header>
  );
}
