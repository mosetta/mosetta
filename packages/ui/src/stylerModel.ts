import { STYLE_PROPERTIES } from '@mosetta/core/internal';
import type { IStyleVariable, TStyles, TStyleState } from '@mosetta/core';
import type { IStyleProperty } from '@mosetta/core/internal';

export interface IStylerStateOption {
  readonly state: TStyleState;
  readonly label: string;
  readonly hint: string;
}

export interface IUpdateDeclarationsOptions {
  readonly styles: TStyles;
  readonly part: string;
  readonly state: TStyleState;
  readonly next: Readonly<Record<string, string>>;
}

/**
 * Pure state-transition and variable-matching logic for `StylerForm`.
 */
export class StylerModel {
  static readonly STATES: readonly IStylerStateOption[] = [
    { state: 'base', label: 'Always', hint: 'How the part looks' },
    { state: 'hover', label: 'Hover', hint: 'Under the pointer' },
    { state: 'current', label: 'Current', hint: 'The link to where the reader is: this page, the chosen category or language' },
    { state: 'mobile', label: 'Mobile', hint: 'On screens up to 640px wide' },
  ];

  static readonly GROUP_LABELS: Readonly<Record<IStyleProperty['group'], string>> = {
    text: 'Text',
    box: 'Box',
    border: 'Border',
    layout: 'Layout',
    effects: 'Effects',
  };

  static readonly HEX_PATTERN = /^#[0-9a-f]{6}$/i;

  static readonly VAR_PATTERN = /^var\((--[a-z0-9-]+)\)$/;

  /** Which theme variables suit a property: colours for a colour, fonts for a font, the rest for sizes. */
  static variableKindOf(property: IStyleProperty): IStyleVariable['kind'] | null {
    if (property.input === 'choice') return null;
    if (property.input === 'color') return 'color';
    return property.name === 'fontFamily' ? 'font' : 'value';
  }

  /** Filters `variables` down to those compatible with `property`. */
  static suitableVariables(property: IStyleProperty, variables: readonly IStyleVariable[]): readonly IStyleVariable[] {
    const kind = StylerModel.variableKindOf(property);
    return kind ? variables.filter((variable) => variable.kind === kind) : [];
  }

  /** Matches a `var(--token)` value against known theme variables. */
  static matchVariable(value: string, variables: readonly IStyleVariable[]): IStyleVariable | null {
    const named = StylerModel.VAR_PATTERN.exec(value.trim())?.[1] ?? null;
    if (!named) return null;
    return variables.find((variable) => variable.name === named) ?? null;
  }

  /** Returns a new `TStyles` map with `part`/`state` declarations replaced and empty buckets pruned. */
  static updateDeclarations({ styles, part, state, next }: IUpdateDeclarationsOptions): TStyles {
    const partStyles: Record<string, Record<string, string>> = { ...styles[part] };
    if (Object.keys(next).length > 0) {
      partStyles[state] = { ...next };
    } else {
      delete partStyles[state];
    }
    const all: Record<string, Record<string, Record<string, string>>> = { ...styles };
    if (Object.keys(partStyles).length > 0) {
      all[part] = partStyles;
    } else {
      delete all[part];
    }
    return all;
  }

  /** Lists style properties not yet present in `declarations`. */
  static remainingProperties(declarations: Readonly<Record<string, string>>): readonly IStyleProperty[] {
    const used = new Set(Object.keys(declarations));
    return STYLE_PROPERTIES.filter((property) => !used.has(property.name));
  }

  /** Deduplicated property groups in declaration order. */
  static availableGroups(remaining: readonly IStyleProperty[]): readonly IStyleProperty['group'][] {
    return [...new Set(remaining.map((property) => property.group))];
  }
}
