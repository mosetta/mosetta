// Search input with leading icon, clear button, Escape-to-clear, and optional hotkey hint slot.
import {
  forwardRef,
  useRef,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { ClassNames } from '../cn';

export type TSearchInputSize = 'sm' | 'md';

export interface ISearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'size'> {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onClear?: () => void;
  readonly hotkeyHint?: ReactNode;
  readonly clearLabel?: string;
  readonly size?: TSearchInputSize;
  readonly testId?: string;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
    return;
  }
  ref.current = value;
}

/** Controlled search field with inline clear trigger and optional keyboard shortcut hint. */
export const SearchInput = forwardRef<HTMLInputElement, ISearchInputProps>(function SearchInput(
  {
    value,
    onChange,
    onClear,
    hotkeyHint,
    clearLabel = 'Clear search',
    size = 'md',
    disabled = false,
    readOnly = false,
    className,
    testId,
    onKeyDown,
    ...props
  },
  ref,
): ReactElement {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const canClear = value.length > 0 && !disabled && !readOnly;

  const setRefs = (node: HTMLInputElement | null): void => {
    inputRef.current = node;
    assignRef(ref, node);
  };

  const triggerClear = (): void => {
    if (onClear) onClear();
    else onChange('');
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === 'Escape' && canClear) {
      event.preventDefault();
      triggerClear();
    }
  };

  return (
    <div className={ClassNames.join(
      'dui-search',
      size === 'sm' && 'dui-search--sm',
      disabled && 'dui-search--disabled',
      className,
    )}
         data-test-id={testId}>
      <svg className="dui-search__icon"
           viewBox="0 0 16 16"
           fill="none"
           aria-hidden="true">
        <circle cx="7"
                cy="7"
                r="4.75"
                stroke="currentColor"
                strokeWidth="1.5" />
        <path d="M10.75 10.75L14 14"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round" />
      </svg>
      <input ref={setRefs}
             type="search"
             className="dui-search__input"
             value={value}
             disabled={disabled}
             readOnly={readOnly}
             data-test-id={testId ? `${testId}-input` : undefined}
             onChange={(event) => onChange(event.target.value)}
             onKeyDown={handleKeyDown}
             {...props} />
      {canClear ? (
        <button type="button"
                className="dui-search__clear"
                aria-label={clearLabel}
                data-test-id={testId ? `${testId}-clear` : undefined}
                onClick={triggerClear}>
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
      {!value && hotkeyHint ? (
        <kbd className="dui-search__hint"
             aria-hidden="true">
          {hotkeyHint}
        </kbd>
      ) : null}
    </div>
  );
});
