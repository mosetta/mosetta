// Accessible Select component with typeahead and optional search filtering.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SelectModel } from '../selectModel';
import type { ISelectOption, TSelectProps } from '../selectModel';
import { SelectMenu, SelectTrigger, useSelectPosition } from './selectMenu';

export type { IMultiSelectProps, ISelectBaseProps, ISelectOption, ISelectProps, TSelectProps } from '../selectModel';

const TYPEAHEAD_RESET_MS = 550;
const OPEN_KEYS = new Set(['Enter', ' ', 'ArrowDown', 'ArrowUp']);

function isPrintableKey(event: KeyboardEvent): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
}

function useOutsideClose(
  closeOn: 'click' | 'pointerdown' | null,
  refs: readonly [RefObject<HTMLElement | null>, RefObject<HTMLElement | null>],
  onClose: () => void,
): void {
  const [triggerRef, menuRef] = refs;
  useEffect(() => {
    if (!closeOn) return undefined;
    // An inline menu changes layout as it closes. Let clicks on the fields and actions below it
    // finish before collapsing it so their targets do not move between pointerdown and pointerup.
    const onInteract = (event: Event): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener(closeOn, onInteract, true);
    return () => document.removeEventListener(closeOn, onInteract, true);
  }, [closeOn, triggerRef, menuRef, onClose]);
}

interface ISelectKeyHandlers {
  readonly open: boolean;
  readonly disabled: boolean;
  readonly multiple: boolean;
  readonly searchable: boolean;
  readonly value: string;
  readonly activeIndex: number;
  readonly visibleOptions: readonly ISelectOption[];
  readonly setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  readonly openMenu: () => void;
  readonly closeMenu: (restoreFocus: boolean) => void;
  readonly commitOption: (opt: ISelectOption) => void;
  readonly onSelectSingle: (value: string) => void;
}

function useSelectKeyboard(ctx: ISelectKeyHandlers): {
  readonly onTriggerKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
} {
  const typeaheadRef = useRef<{ buffer: string; at: number }>({ buffer: '', at: 0 });

  const handleNavigationKey = useCallback((event: KeyboardEvent): boolean => {
    const key = event.key;
    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      ctx.closeMenu(true);
      return true;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      const step = key === 'ArrowDown' ? 1 : -1;
      ctx.setActiveIndex((cur) => SelectModel.nextEnabledIndex(ctx.visibleOptions, cur < 0 ? (step > 0 ? -1 : 0) : cur, step));
      return true;
    }
    if (key === 'Home' || key === 'End') {
      event.preventDefault();
      ctx.setActiveIndex(key === 'Home'
        ? SelectModel.firstEnabledIndex(ctx.visibleOptions)
        : SelectModel.lastEnabledIndex(ctx.visibleOptions));
      return true;
    }
    if (key === 'Enter' || (!ctx.searchable && key === ' ')) {
      event.preventDefault();
      const target = ctx.visibleOptions[ctx.activeIndex];
      if (target && !target.disabled) ctx.commitOption(target);
      return true;
    }
    return false;
  }, [ctx]);

  const handleTypeahead = useCallback((key: string): void => {
    const now = Date.now();
    const prev = typeaheadRef.current;
    const nextBuffer = now - prev.at <= TYPEAHEAD_RESET_MS ? `${prev.buffer}${key}` : key;
    typeaheadRef.current = { buffer: nextBuffer, at: now };
    const found = SelectModel.findTypeaheadIndex(ctx.visibleOptions, nextBuffer, Math.max(0, ctx.activeIndex));
    if (found < 0) return;
    if (ctx.open) {
      ctx.setActiveIndex(found);
      return;
    }
    const opt = ctx.visibleOptions[found];
    if (!ctx.multiple && opt && !opt.disabled && opt.value !== ctx.value) ctx.onSelectSingle(opt.value);
  }, [ctx]);

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (ctx.disabled) return;
    if (!ctx.open) {
      if (OPEN_KEYS.has(event.key)) {
        event.preventDefault();
        ctx.openMenu();
      } else if (isPrintableKey(event)) {
        handleTypeahead(event.key);
      }
      return;
    }
    if (!handleNavigationKey(event) && !ctx.searchable && isPrintableKey(event)) {
      handleTypeahead(event.key);
    }
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    handleNavigationKey(event);
  };

  return { onTriggerKeyDown, onSearchKeyDown };
}

function activeDescendantOf(ctx: { readonly open: boolean; readonly listboxId: string; readonly activeIndex: number; readonly count: number }): string | undefined {
  return ctx.open && ctx.activeIndex >= 0 && ctx.activeIndex < ctx.count ? `${ctx.listboxId}-opt-${ctx.activeIndex}` : undefined;
}

function renderInPortal(menuEl: ReactElement | null): ReactElement | null {
  if (!menuEl) return null;
  if (typeof document !== 'undefined' && document.body) return createPortal(menuEl, document.body);
  return menuEl;
}

function SelectHiddenInputs({ name, multiple, singleValue, multiValues }: {
  readonly name: string | undefined;
  readonly multiple: boolean;
  readonly singleValue: string;
  readonly multiValues: readonly string[];
}): ReactElement | null {
  if (!name) return null;
  if (!multiple) {
    return <input type="hidden"
                  name={name}
                  value={singleValue} />;
  }
  return (
    <>
      {multiValues.map((val) => (
        <input key={val}
               type="hidden"
               name={name}
               value={val} />
      ))}
    </>
  );
}

function useSelectState(props: TSelectProps) {
  const { options, searchable = false, disabled = false } = props;
  const isMultiple = props.multiple === true;
  const singleValue = isMultiple ? '' : props.value;
  const multiValues: readonly string[] = isMultiple ? props.value : [];
  const selectedSet = useMemo(() => new Set(multiValues), [multiValues]);
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const visibleOptions = useMemo(() => (searchable ? SelectModel.filterOptions(options, searchQuery) : options), [options, searchable, searchQuery]);
  const selectedOption = useMemo(() => (isMultiple ? null : options.find((opt) => opt.value === singleValue) ?? null), [isMultiple, options, singleValue]);
  const selectedOptions = useMemo(
    () => (isMultiple ? multiValues.map((val) => options.find((opt) => opt.value === val) ?? { value: val, label: val }) : []),
    [isMultiple, multiValues, options],
  );
  const position = useSelectPosition(open && !props.inline, triggerRef);
  const closeMenu = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    setSearchQuery('');
    if (restoreFocus) triggerRef.current?.focus();
  }, []);
  const openMenu = useCallback((): void => {
    if (disabled) return;
    const idx = isMultiple
      ? options.findIndex((opt) => selectedSet.has(opt.value) && !opt.disabled)
      : options.findIndex((opt) => opt.value === singleValue && !opt.disabled);
    setActiveIndex(idx >= 0 ? idx : SelectModel.firstEnabledIndex(options));
    setOpen(true);
  }, [disabled, isMultiple, options, selectedSet, singleValue]);
  const onSelectSingle = useCallback((next: string): void => {
    if (!props.multiple) props.onChange(next);
  }, [props]);
  const commitOption = useCallback((opt: ISelectOption): void => {
    if (opt.disabled) return;
    if (props.multiple) {
      props.onChange(SelectModel.toggleValue(props.value, opt.value));
      return;
    }
    if (opt.value !== props.value) props.onChange(opt.value);
    closeMenu(true);
  }, [closeMenu, props]);
  const removeChip = useCallback((val: string): void => {
    if (props.multiple) props.onChange(SelectModel.removeValue(props.value, val));
  }, [props]);
  useEffect(() => {
    if (open && searchable) searchRef.current?.focus();
  }, [open, searchable]);
  const closeWithoutFocus = useCallback(() => closeMenu(false), [closeMenu]);
  const closeOn = props.inline ? 'click' : 'pointerdown';
  useOutsideClose(open ? closeOn : null, [triggerRef, menuRef], closeWithoutFocus);
  useEffect(() => {
    if (!open || !props.inline) return undefined;
    const dismissFromOutside = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      event.preventDefault();
      closeMenu(true);
    };
    document.addEventListener('keydown', dismissFromOutside);
    return () => document.removeEventListener('keydown', dismissFromOutside);
  }, [open, props.inline, closeMenu]);
  const keyboard = useSelectKeyboard({
    open, disabled, multiple: isMultiple, searchable, value: singleValue, activeIndex, visibleOptions, setActiveIndex, openMenu, closeMenu, commitOption, onSelectSingle,
  });
  const onSearchChange = (next: string): void => {
    setSearchQuery(next);
    setActiveIndex(SelectModel.firstEnabledIndex(SelectModel.filterOptions(options, next)));
  };
  return {
    isMultiple, singleValue, multiValues, selectedSet, listboxId, triggerRef, menuRef, searchRef,
    open, searchQuery, activeIndex, setActiveIndex, visibleOptions, selectedOption, selectedOptions,
    position, closeMenu, openMenu, commitOption, removeChip, onSearchChange, ...keyboard,
  };
}

export function Select(props: TSelectProps): ReactElement {
  const { searchable = false, disabled = false, invalid = false } = props;
  const s = useSelectState(props);
  const activeDescendant = activeDescendantOf({ open: s.open, listboxId: s.listboxId, activeIndex: s.activeIndex, count: s.visibleOptions.length });
  const menuEl = s.open ? <SelectMenu listboxId={s.listboxId}
                                      options={s.visibleOptions}
                                      value={s.singleValue}
                                      multiple={s.isMultiple}
                                      selectedValues={s.selectedSet}
                                      activeIndex={s.activeIndex}
                                      searchable={searchable}
                                      searchQuery={s.searchQuery}
                                      searchPlaceholder={props.searchPlaceholder ?? 'Filter options…'}
                                      emptyLabel={props.emptyLabel ?? 'No matching options'}
                                      position={s.position}
                                      menuClassName={props.inline ? `nc-select__menu--inline ${props.menuClassName ?? ''}` : props.menuClassName}
                                      menuRef={s.menuRef}
                                      searchRef={s.searchRef}
                                      onSearchChange={s.onSearchChange}
                                      onSearchKeyDown={s.onSearchKeyDown}
                                      onHoverIndex={s.setActiveIndex}
                                      onSelectOption={s.commitOption} /> : null;
  return (
    <>
      <SelectHiddenInputs name={props.name}
                          multiple={s.isMultiple}
                          singleValue={s.singleValue}
                          multiValues={s.multiValues} />
      <SelectTrigger triggerRef={s.triggerRef}
                     id={props.id}
                     open={s.open}
                     listboxId={s.listboxId}
                     activeDescendant={activeDescendant}
                     ariaLabel={props.ariaLabel}
                     ariaLabelledBy={props.ariaLabelledBy}
                     disabled={disabled}
                     invalid={invalid}
                     testId={props.testId}
                     dataField={props.dataField}
                     value={s.isMultiple ? s.multiValues.join(',') : s.singleValue}
                     multiple={s.isMultiple}
                     selectedOptions={s.selectedOptions}
                     onRemoveValue={s.removeChip}
                     tooltip={props.tooltip}
                     className={props.className}
                     stopPropagation={props.stopPropagation}
                     dataAttrs={props.dataAttrs}
                     displayLabel={s.selectedOption ? s.selectedOption.label : (props.placeholder ?? 'Select…')}
                     isPlaceholder={s.isMultiple ? s.selectedOptions.length === 0 : !s.selectedOption}
                     onClick={() => (s.open ? s.closeMenu(false) : s.openMenu())}
                     onKeyDown={s.onTriggerKeyDown} />
      {props.inline ? menuEl : renderInPortal(menuEl)}
    </>
  );
}
