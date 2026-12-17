// Accessible Tabs, TabPanel, and SegmentedControl with full WAI-ARIA keyboard navigation.
import { useId, useRef, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { ClassNames } from '../cn';
import { TabsModel } from '../tabsModel';

export type TTabsSize = 'sm' | 'md';

export interface ITabItem<TValue extends string = string> {
  readonly value: TValue;
  readonly label: ReactNode;
  readonly count?: number;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
}

export interface ITabsProps<TValue extends string = string> {
  readonly items: readonly ITabItem<TValue>[];
  readonly value: TValue;
  readonly onChange: (value: TValue) => void;
  readonly ariaLabel?: string;
  readonly idPrefix?: string;
  readonly size?: TTabsSize;
  readonly className?: string;
  readonly testId?: string;
}

export interface ITabPanelProps {
  readonly value: string;
  readonly activeValue: string;
  readonly idPrefix: string;
  readonly children: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}

export interface ISegmentedControlProps<TValue extends string = string> extends ITabsProps<TValue> {
  readonly fullWidth?: boolean;
}

interface ITabListInternalProps<TValue extends string> {
  readonly items: readonly ITabItem<TValue>[];
  readonly value: TValue;
  readonly onChange: (value: TValue) => void;
  readonly ariaLabel?: string;
  readonly idPrefix?: string;
  readonly listClassName: string;
  readonly itemClassName: string;
  readonly testId?: string;
}

function TabListBase<TValue extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  idPrefix,
  listClassName,
  itemClassName,
  testId,
}: ITabListInternalProps<TValue>): ReactElement {
  const autoId = useId();
  const prefix = idPrefix ?? autoId;
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectedIdx = items.findIndex((item) => item.value === value && !item.disabled);
  const firstEnabledIdx = items.findIndex((item) => !item.disabled);
  const rovingIdx = selectedIdx >= 0 ? selectedIdx : firstEnabledIdx;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const nextIdx = TabsModel.nextIndex(items, index, event.key);
    if (nextIdx < 0) return;
    event.preventDefault();
    const target = items[nextIdx];
    if (!target) return;
    buttonRefs.current[nextIdx]?.focus();
    if (target.value !== value) onChange(target.value);
  };

  return (
    <div role="tablist"
         aria-label={ariaLabel}
         className={listClassName}
         data-test-id={testId}>
      {items.map((item, idx) => {
        const selected = item.value === value;
        const tabId = `${prefix}-tab-${item.value}`;
        const panelId = idPrefix ? `${prefix}-panel-${item.value}` : undefined;
        return (
          <button key={item.value}
                  ref={(node) => {
                    buttonRefs.current[idx] = node;
                  }}
                  id={tabId}
                  type="button"
                  role="tab"
                  className={itemClassName}
                  aria-selected={selected}
                  aria-controls={panelId}
                  disabled={item.disabled}
                  tabIndex={idx === rovingIdx ? 0 : -1}
                  data-value={item.value}
                  data-test-id={testId ? `${testId}-${item.value}` : undefined}
                  onClick={() => {
                    if (!item.disabled && item.value !== value) onChange(item.value);
                  }}
                  onKeyDown={(event) => onKeyDown(event, idx)}>
            {item.icon ? <span aria-hidden="true">{item.icon}</span> : null}
            <span>{item.label}</span>
            {item.count !== undefined ? <span className="dui-tabs__count">{item.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** Horizontal underline tab bar with roving tabindex and ArrowLeft/ArrowRight/Home/End navigation. */
export function Tabs<TValue extends string = string>({
  size = 'md',
  className,
  ...props
}: ITabsProps<TValue>): ReactElement {
  return (
    <TabListBase {...props}
                 listClassName={ClassNames.join('dui-tabs', size === 'sm' && 'dui-tabs--sm', className)}
                 itemClassName="dui-tabs__tab" />
  );
}

/** Companion panel region paired with `Tabs` via matching `idPrefix` and `value`. */
export function TabPanel({
  value,
  activeValue,
  idPrefix,
  children,
  className,
  testId,
}: ITabPanelProps): ReactElement | null {
  if (value !== activeValue) return null;
  return (
    <div id={`${idPrefix}-panel-${value}`}
         role="tabpanel"
         aria-labelledby={`${idPrefix}-tab-${value}`}
         className={ClassNames.join('dui-tabs__panel', className)}
         data-test-id={testId}>
      {children}
    </div>
  );
}

/** Compact pill segmented switcher sharing the full WAI-ARIA tablist keyboard model. */
export function SegmentedControl<TValue extends string = string>({
  size = 'md',
  fullWidth = false,
  className,
  ...props
}: ISegmentedControlProps<TValue>): ReactElement {
  return (
    <TabListBase {...props}
                 listClassName={ClassNames.join(
                   'dui-segmented',
                   size === 'sm' && 'dui-segmented--sm',
                   fullWidth && 'dui-segmented--full',
                   className,
                 )}
                 itemClassName="dui-segmented__item" />
  );
}
