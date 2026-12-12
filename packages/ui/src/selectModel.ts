// Pure state, filtering, typeahead, and viewport positioning model for @mosetta/ui Select.

export interface ISelectBaseProps {
  readonly options: readonly ISelectOption[];
  readonly id?: string;
  readonly name?: string;
  readonly placeholder?: string;
  readonly emptyLabel?: string;
  readonly searchable?: boolean;
  readonly inline?: boolean;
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

export interface ISelectProps extends ISelectBaseProps {
  readonly multiple?: false;
  readonly value: string;
  readonly onChange: (value: string) => void;
}

export interface IMultiSelectProps extends ISelectBaseProps {
  readonly multiple: true;
  readonly value: readonly string[];
  readonly onChange: (value: string[]) => void;
}

export type TSelectProps = ISelectProps | IMultiSelectProps;

export interface ISelectOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly group?: string;
}

export interface ISelectRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
}

export interface ISelectViewport {
  readonly width: number;
  readonly height: number;
}

export interface ISelectMenuPosition {
  readonly top: number;
  readonly left: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly placement: 'bottom' | 'top';
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;
const MIN_MENU_WIDTH = 160;
const MIN_USABLE_HEIGHT = 120;

export class SelectModel {
  static toggleValue(values: readonly string[], value: string): string[] {
    return values.includes(value) ? values.filter((one) => one !== value) : [...values, value];
  }

  static removeValue(values: readonly string[], value: string): string[] {
    return values.filter((one) => one !== value);
  }

  static filterOptions(options: readonly ISelectOption[], query: string): readonly ISelectOption[] {
    const clean = query.trim().toLowerCase();
    if (!clean) return options;
    return options.filter((opt) => (
      opt.label.toLowerCase().includes(clean)
      || opt.value.toLowerCase().includes(clean)
      || (opt.description ? opt.description.toLowerCase().includes(clean) : false)
    ));
  }

  static firstEnabledIndex(options: readonly ISelectOption[]): number {
    for (let i = 0; i < options.length; i += 1) {
      if (!options[i]?.disabled) return i;
    }
    return -1;
  }

  static lastEnabledIndex(options: readonly ISelectOption[]): number {
    for (let i = options.length - 1; i >= 0; i -= 1) {
      if (!options[i]?.disabled) return i;
    }
    return -1;
  }

  static nextEnabledIndex(options: readonly ISelectOption[], startIndex: number, step: 1 | -1): number {
    const total = options.length;
    if (total === 0) return -1;
    let idx = startIndex;
    for (let visited = 0; visited < total; visited += 1) {
      idx = (idx + step + total) % total;
      if (!options[idx]?.disabled) return idx;
    }
    return -1;
  }

  static findTypeaheadIndex(options: readonly ISelectOption[], query: string, fromIndex: number): number {
    const clean = query.trim().toLowerCase();
    if (!clean || options.length === 0) return -1;
    const total = options.length;
    const start = fromIndex >= 0 ? fromIndex : 0;
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (start + offset) % total;
      const opt = options[idx];
      if (!opt || opt.disabled) continue;
      if (opt.label.trim().toLowerCase().startsWith(clean)) return idx;
    }
    return -1;
  }

  static computeMenuPosition(
    rect: ISelectRect,
    viewport: ISelectViewport,
    preferredMaxHeight = 280,
  ): ISelectMenuPosition {
    const spaceBelow = Math.max(0, viewport.height - rect.bottom - VIEWPORT_MARGIN - MENU_GAP);
    const spaceAbove = Math.max(0, rect.top - VIEWPORT_MARGIN - MENU_GAP);
    const flipTop = spaceBelow < MIN_USABLE_HEIGHT && spaceAbove > spaceBelow;
    const available = flipTop ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(88, Math.min(preferredMaxHeight, available || preferredMaxHeight));
    const maxWidth = Math.max(MIN_MENU_WIDTH, viewport.width - VIEWPORT_MARGIN * 2);
    const minWidth = Math.min(maxWidth, Math.max(rect.width, MIN_MENU_WIDTH));
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, viewport.width - VIEWPORT_MARGIN - minWidth),
    );
    const top = flipTop
      ? Math.max(VIEWPORT_MARGIN, rect.top - MENU_GAP - maxHeight)
      : Math.min(viewport.height - VIEWPORT_MARGIN - 40, rect.bottom + MENU_GAP);

    return {
      top,
      left,
      minWidth,
      maxWidth,
      maxHeight,
      placement: flipTop ? 'top' : 'bottom',
    };
  }
}
