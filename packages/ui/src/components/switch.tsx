// Accessible role="switch" toggle control (NovaContour .dui-switch).
import { useId, type ReactElement, type ReactNode } from 'react';
import { ClassNames } from '../cn';

export type TSwitchSize = 'sm' | 'md';

export interface ISwitchProps {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly size?: TSwitchSize;
  readonly id?: string;
  readonly name?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly testId?: string;
}

function SwitchText({
  controlId,
  labelId,
  descId,
  label,
  description,
}: {
  readonly controlId: string;
  readonly labelId?: string;
  readonly descId?: string;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
}): ReactElement | null {
  if (!label && !description) return null;
  return (
    <span className="dui-switch__text">
      {label ? (
        <label id={labelId}
               htmlFor={controlId}
               className="dui-switch__label">
          {label}
        </label>
      ) : null}
      {description ? (
        <span id={descId}
              className="dui-switch__desc">
          {description}
        </span>
      ) : null}
    </span>
  );
}

/** Accessible boolean toggle with WAI-ARIA role="switch" and optional label/description. */
export function Switch({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  size = 'md',
  id,
  name,
  ariaLabel,
  className,
  testId,
}: ISwitchProps): ReactElement {
  const autoId = useId();
  const controlId = id ?? autoId;
  const labelId = label ? `${controlId}-label` : undefined;
  const descId = description ? `${controlId}-desc` : undefined;

  const toggle = (): void => {
    if (disabled) return;
    onCheckedChange(!checked);
  };

  return (
    <div className={ClassNames.join(
      'dui-switch',
      size === 'sm' && 'dui-switch--sm',
      disabled && 'dui-switch--disabled',
      className,
    )}
         data-test-id={testId ? `${testId}-wrap` : undefined}>
      <button id={controlId}
              type="button"
              role="switch"
              className="dui-switch__control"
              aria-checked={checked}
              aria-label={ariaLabel}
              aria-labelledby={ariaLabel ? undefined : labelId}
              aria-describedby={descId}
              disabled={disabled}
              data-state={checked ? 'checked' : 'unchecked'}
              data-test-id={testId}
              onClick={toggle}>
        <span className="dui-switch__thumb"
              aria-hidden="true" />
      </button>
      {name ? (
        <input type="hidden"
               name={name}
               value={checked ? 'true' : 'false'} />
      ) : null}
      <SwitchText controlId={controlId}
                  labelId={labelId}
                  descId={descId}
                  label={label}
                  description={description} />
    </div>
  );
}
