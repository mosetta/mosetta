// Accessible portal-rendered Select component supporting typeahead and optional search filtering.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SelectModel } from '../selectModel';
import type { ISelectOption } from '../selectModel';
import { SelectMenu, SelectTrigger, useSelectPosition } from './selectMenu';

export type { ISelectOption } from '../selectModel';

export interface ISelectProps {
  readonly options: readonly ISelectOption[];
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly id?: string;
  readonly name?: string;
  readonly placeholder?: string;
  readonly emptyLabel?: string;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly className?: string;
  readonly menuClassName?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly testId?: string;
  readonly dataField?: string;
  readonly tooltip?: string;
  readonly stopPropagation?: boolean;
  readonly dataAttrs?: Readonly<Record<string, string | boolean | undefined>>;
}

const TYPEAHEAD_RESET_MS = 550;
const OPEN_KEYS = new Set(['Enter', ' ', 'ArrowDown', 'ArrowUp']);

function isPrintableKey(event: KeyboardEvent): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
}

function useOutsideClose(
  open: boolean,
  refs: readonly [RefObject<HTMLElement | null>, RefObject<HTMLElement | null>],
  onClose: () => void,
): void {
  const [triggerRef, menuRef] = refs;
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, triggerRef, menuRef, onClose]);
}

interface ISelectKeyHandlers {
  readonly open: boolean;
  readonly disabled: boolean;
  readonly searchable: boolean;
  readonly value: string;
  readonly activeIndex: number;
  readonly visibleOptions: readonly ISelectOption[];
  readonly setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  readonly openMenu: () => void;
  readonly closeMenu: (restoreFocus: boolean) => void;
  readonly commitOption: (opt: ISelectOption) => void;
  readonly onChange: (value: string) => void;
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
    if (opt && !opt.disabled && opt.value !== ctx.value) ctx.onChange(opt.value);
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

export function Select(props: ISelectProps): ReactElement {
  const { options, value, onChange, searchable = false, disabled = false, invalid = false } = props;
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);

  const visibleOptions = useMemo(
    () => (searchable ? SelectModel.filterOptions(options, searchQuery) : options),
    [options, searchable, searchQuery],
  );
  const selectedOption = useMemo(() => options.find((opt) => opt.value === value) ?? null, [options, value]);
  const position = useSelectPosition(open, triggerRef);

  const closeMenu = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    setSearchQuery('');
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const openMenu = useCallback((): void => {
    if (disabled) return;
    const selectedIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : SelectModel.firstEnabledIndex(options));
    setOpen(true);
  }, [disabled, options, value]);

  const commitOption = useCallback((opt: ISelectOption): void => {
    if (opt.disabled) return;
    if (opt.value !== value) onChange(opt.value);
    closeMenu(true);
  }, [closeMenu, onChange, value]);

  useEffect(() => {
    if (open && searchable) searchRef.current?.focus();
  }, [open, searchable]);
  const closeWithoutFocus = useCallback(() => closeMenu(false), [closeMenu]);
  useOutsideClose(open, [triggerRef, menuRef], closeWithoutFocus);

  const { onTriggerKeyDown, onSearchKeyDown } = useSelectKeyboard({
    open, disabled, searchable, value, activeIndex, visibleOptions, setActiveIndex, openMenu, closeMenu, commitOption, onChange,
  });

  const onSearchChange = (next: string): void => {
    setSearchQuery(next);
    setActiveIndex(SelectModel.firstEnabledIndex(SelectModel.filterOptions(options, next)));
  };
  const activeDescendant = activeDescendantOf({ open, listboxId, activeIndex, count: visibleOptions.length });
  const menuEl = open ? <SelectMenu listboxId={listboxId}
                                    options={visibleOptions}
                                    value={value}
                                    activeIndex={activeIndex}
                                    searchable={searchable}
                                    searchQuery={searchQuery}
                                    searchPlaceholder={props.searchPlaceholder ?? 'Filter options…'}
                                    emptyLabel={props.emptyLabel ?? 'No matching options'}
                                    position={position}
                                    menuClassName={props.menuClassName}
                                    menuRef={menuRef}
                                    searchRef={searchRef}
                                    onSearchChange={onSearchChange}
                                    onSearchKeyDown={onSearchKeyDown}
                                    onHoverIndex={setActiveIndex}
                                    onSelectOption={commitOption} /> : null;

  return (
    <>
      {props.name ? <input type="hidden"
                           name={props.name}
                           value={value} /> : null}
      <SelectTrigger triggerRef={triggerRef}
                     id={props.id}
                     open={open}
                     listboxId={listboxId}
                     activeDescendant={activeDescendant}
                     ariaLabel={props.ariaLabel}
                     ariaLabelledBy={props.ariaLabelledBy}
                     disabled={disabled}
                     invalid={invalid}
                     testId={props.testId}
                     dataField={props.dataField}
                     value={value}
                     tooltip={props.tooltip}
                     className={props.className}
                     stopPropagation={props.stopPropagation}
                     dataAttrs={props.dataAttrs}
                     displayLabel={selectedOption ? selectedOption.label : (props.placeholder ?? 'Select…')}
                     isPlaceholder={!selectedOption}
                     onClick={() => (open ? closeMenu(false) : openMenu())}
                     onKeyDown={onTriggerKeyDown} />
      {renderInPortal(menuEl)}
    </>
  );
}
