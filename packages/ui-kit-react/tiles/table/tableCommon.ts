import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ITableSettings {
  /**
   * The table as text: a row per line, cells split by `|` (a `\|` stays in its cell); each cell
   * takes the inline markup (**bold**, *italic*, [link](url)). One string, so it is translated —
   * and linked to i18n — whole, like a paragraph.
   */
  readonly text: string;
  /** the first row names the columns */
  readonly header: boolean;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

export const TABLE_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Table' },
  { name: 'head', label: 'Header cell' },
  { name: 'cell', label: 'Cell' },
];

/** the rows of the text: lines, cells split by an unescaped `|`, trimmed; blank lines dropped */
export function tableRows(text: string): string[][] {
  return text.split('\n')
    .filter((line) => line.trim())
    .map((line) => line.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|')));
}
