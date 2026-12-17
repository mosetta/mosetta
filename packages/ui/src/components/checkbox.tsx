// Accessible native-backed Checkbox with checked/indeterminate support (NovaContour .dui-checkbox).
import { useEffect, useId, useRef, type ReactElement, type ReactNode } from 'react';
import { ClassNames } from '../cn';

export interface ICheckboxProps {
  readonly checked: boolean;
  readonly indeterminate?: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly value?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly testId?: string;
}

function CheckboxMark({ checked, indeterminate }: { readonly checked: boolean; readonly indeterminate: boolean }): ReactElement | null {
  if (indeterminate) {
    return (
      <svg className="dui-checkbox__icon"
           viewBox="0 0 12 12"
           fill="none">
        <path d="M2.5 6H9.5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round" />
      </svg>
    );
  }
  if (!checked) return null;
  return (
    <svg className="dui-checkbox__icon"
         viewBox="0 0 12 12"
         fill="none">
      <path d="M2.25 6.25L4.75 8.75L9.75 3.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round" />
    </svg>
  );
}

/** Native-input checkbox with indeterminate state and NovaContour token styling. */
export function Checkbox({
  checked,
  indeterminate = false,
  onCheckedChange,
  label,
  description,
  disabled = false,
  id,
  name,
  value,
  ariaLabel,
  className,
  testId,
}: ICheckboxProps): ReactElement {
  const autoId = useId();
  const inputId = id ?? autoId;
  const descId = description ? `${inputId}-desc` : undefined;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const active = checked || indeterminate;

  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <label htmlFor={inputId}
           className={ClassNames.join('dui-checkbox', disabled && 'dui-checkbox--disabled', className)}
           data-test-id={testId ? `${testId}-wrap` : undefined}>
      <span className="dui-checkbox__control">
        <input ref={inputRef}
               id={inputId}
               type="checkbox"
               className="dui-checkbox__input"
               checked={checked}
               disabled={disabled}
               name={name}
               value={value}
               aria-label={ariaLabel}
               aria-checked={indeterminate ? 'mixed' : checked}
               aria-describedby={descId}
               data-test-id={testId}
               onChange={(event) => onCheckedChange(event.target.checked)} />
        <span className={ClassNames.join('dui-checkbox__box', active && 'dui-checkbox__box--checked')}
              aria-hidden="true">
          <CheckboxMark checked={checked}
                        indeterminate={indeterminate} />
        </span>
      </span>
      {(label || description) ? (
        <span className="dui-checkbox__text">
          {label ? <span className="dui-checkbox__label">{label}</span> : null}
          {description ? (
            <span id={descId}
                  className="dui-checkbox__desc">
              {description}
            </span>
          ) : null}
        </span>
      ) : null}
    </label>
  );
}
