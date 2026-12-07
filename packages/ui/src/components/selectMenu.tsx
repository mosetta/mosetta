// Portal dropdown menu and viewport positioning hook for @mosetta/ui Select.
import { useEffect, useState } from 'react';
import type { KeyboardEvent, ReactElement, RefObject } from 'react';
import { ClassNames } from '../cn';
import { SelectModel } from '../selectModel';
import type { ISelectMenuPosition, ISelectOption } from '../selectModel';

export function ChevronIcon(): ReactElement {
  return (
    <svg className="nc-select__chevron"
         viewBox="0 0 16 16"
         width={14}
         height={14}
         aria-hidden="true">
      <path d="M4 6l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round" />
    </svg>
  );
}

export function useSelectPosition(
  open: boolean,
  triggerRef: RefObject<HTMLButtonElement | null>,
): ISelectMenuPosition | null {
  const [position, setPosition] = useState<ISelectMenuPosition | null>(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const measure = (): void => {
      const el = triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setPosition(SelectModel.computeMenuPosition(
        { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width },
        { width: window.innerWidth || 1024, height: window.innerHeight || 768 },
      ));
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, triggerRef]);

  return position;
}

export interface ISelectMenuProps {
  readonly listboxId: string;
  readonly options: readonly ISelectOption[];
  readonly value: string;
  readonly activeIndex: number;
  readonly searchable: boolean;
  readonly searchQuery: string;
  readonly searchPlaceholder: string;
  readonly emptyLabel: string;
  readonly position: ISelectMenuPosition | null;
  readonly menuClassName?: string;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly searchRef: RefObject<HTMLInputElement | null>;
  readonly onSearchChange: (next: string) => void;
  readonly onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onHoverIndex: (index: number) => void;
  readonly onSelectOption: (option: ISelectOption) => void;
}

function SelectOptionRow({
  option,
  optionId,
  selected,
  active,
  onHover,
  onSelect,
}: {
  readonly option: ISelectOption;
  readonly optionId: string;
  readonly selected: boolean;
  readonly active: boolean;
  readonly onHover: () => void;
  readonly onSelect: () => void;
}): ReactElement {
  return (
    <div id={optionId}
         role="option"
         aria-selected={selected}
         aria-disabled={option.disabled || undefined}
         data-value={option.value}
         data-active={active || undefined}
         className={ClassNames.join(
           'nc-select__option',
           selected && 'nc-select__option--selected',
           active && 'nc-select__option--active',
           option.disabled && 'nc-select__option--disabled',
         )}
         onMouseEnter={() => {
           if (!option.disabled) onHover();
         }}
         onMouseDown={(event) => {
           event.preventDefault();
         }}
         onClick={onSelect}>
      <span className="nc-select__option-label">{option.label}</span>
      {option.description ? <span className="nc-select__option-desc">{option.description}</span> : null}
    </div>
  );
}

export interface ISelectTriggerProps {
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly id?: string;
  readonly open: boolean;
  readonly listboxId: string;
  readonly activeDescendant?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly testId?: string;
  readonly dataField?: string;
  readonly value: string;
  readonly tooltip?: string;
  readonly className?: string;
  readonly displayLabel: string;
  readonly isPlaceholder: boolean;
  readonly stopPropagation?: boolean;
  readonly dataAttrs?: Readonly<Record<string, string | boolean | undefined>>;
  readonly onClick: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

export function SelectTrigger(props: ISelectTriggerProps): ReactElement {
  return (
    <button {...props.dataAttrs}
            ref={props.triggerRef}
            type="button"
            id={props.id}
            role="combobox"
            aria-haspopup="listbox"
            aria-expanded={props.open}
            aria-controls={props.open ? props.listboxId : undefined}
            aria-activedescendant={props.activeDescendant}
            aria-label={props.ariaLabel}
            aria-labelledby={props.ariaLabelledBy}
            aria-disabled={props.disabled || undefined}
            aria-invalid={props.invalid || undefined}
            disabled={props.disabled}
            data-test-id={props.testId}
            data-field={props.dataField}
            data-value={props.value}
            data-select-trigger=""
            data-tooltip={props.tooltip}
            className={ClassNames.join('nc-select', props.invalid && 'nc-select--invalid', props.className)}
            onClick={(event) => {
              if (props.stopPropagation) event.stopPropagation();
              props.onClick();
            }}
            onKeyDown={props.onKeyDown}>
      <span className={ClassNames.join('nc-select__value', props.isPlaceholder && 'nc-select__value--placeholder')}>
        {props.displayLabel}
      </span>
      <ChevronIcon />
    </button>
  );
}

export function SelectMenu(props: ISelectMenuProps): ReactElement {
  const style = props.position
    ? {
      top: `${props.position.top}px`,
      left: `${props.position.left}px`,
      minWidth: `${props.position.minWidth}px`,
      maxWidth: `${props.position.maxWidth}px`,
    }
    : undefined;

  return (
    <div ref={props.menuRef}
         className={ClassNames.join('nc-select__menu', props.menuClassName)}
         data-select-menu=""
         data-placement={props.position?.placement ?? 'bottom'}
         style={style}>
      {props.searchable ? (
        <div className="nc-select__search-wrap">
          <input ref={props.searchRef}
                 type="search"
                 className="nc-select__search"
                 data-select-search=""
                 aria-label={props.searchPlaceholder}
                 placeholder={props.searchPlaceholder}
                 value={props.searchQuery}
                 onChange={(event) => props.onSearchChange(event.target.value)}
                 onKeyDown={props.onSearchKeyDown} />
        </div>
      ) : null}
      <div id={props.listboxId}
           role="listbox"
           className="nc-select__list"
           style={props.position ? { maxHeight: `${props.position.maxHeight}px` } : undefined}>
        {props.options.length === 0 ? (
          <div className="nc-select__empty"
               role="status">{props.emptyLabel}</div>
        ) : props.options.map((option, idx) => {
          const prevGroup = idx > 0 ? props.options[idx - 1]?.group : undefined;
          const showGroup = Boolean(option.group && option.group !== prevGroup);
          return (
            <div key={`${option.group ?? ''}:${option.value}`}>
              {showGroup ? <div className="nc-select__group"
                                role="presentation">{option.group}</div> : null}
              <SelectOptionRow option={option}
                               optionId={`${props.listboxId}-opt-${idx}`}
                               selected={option.value === props.value}
                               active={idx === props.activeIndex}
                               onHover={() => props.onHoverIndex(idx)}
                               onSelect={() => props.onSelectOption(option)} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
