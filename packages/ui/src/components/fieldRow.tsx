// Structured form field container with label, description, validation error, and vertical/horizontal layouts.
import type { ReactElement, ReactNode } from 'react';
import { ClassNames } from '../cn';

export type TFieldRowLayout = 'vertical' | 'horizontal';

export interface IFieldRowProps {
  readonly label: ReactNode;
  readonly htmlFor?: string;
  readonly description?: ReactNode;
  readonly error?: ReactNode;
  readonly required?: boolean;
  readonly layout?: TFieldRowLayout;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}

/** Form field wrapper pairing a label, description, control slot, and accessible error alert. */
export function FieldRow({
  label,
  htmlFor,
  description,
  error,
  required = false,
  layout = 'vertical',
  actions,
  children,
  className,
  testId,
}: IFieldRowProps): ReactElement {
  return (
    <div className={ClassNames.join(
      'dui-field-row',
      layout === 'horizontal' && 'dui-field-row--horizontal',
      error ? 'dui-field-row--invalid' : undefined,
      className,
    )}
         data-test-id={testId}>
      <div className="dui-field-row__meta">
        <div className="dui-field-row__label-row">
          <label className="dui-field-row__label"
                 htmlFor={htmlFor}>
            <span>{label}</span>
            {required ? (
              <span className="dui-field-row__required"
                    aria-hidden="true">*</span>
            ) : null}
          </label>
          {actions ? <span className="dui-field-row__actions">{actions}</span> : null}
        </div>
        {layout === 'horizontal' && description ? (
          <p className="dui-field-row__desc">{description}</p>
        ) : null}
      </div>
      <div className="dui-field-row__control">
        {children}
        {layout === 'vertical' && description ? (
          <p className="dui-field-row__desc">{description}</p>
        ) : null}
        {error ? (
          <p className="dui-field-row__error"
             role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
