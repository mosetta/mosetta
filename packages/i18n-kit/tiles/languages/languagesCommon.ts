import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface ILanguagesSettings {
  /** how each language is named: in English, in itself, or in the reader's language */
  readonly names: 'english' | 'native' | 'reader';
  /** what stands between two names */
  readonly separator: string;
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

export const LANGUAGES_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'List' },
  { name: 'link', label: 'Language' },
  { name: 'separator', label: 'Separator' },
];

/**
 * Formats language codes into display names using `Intl.DisplayNames`.
 */
export class LanguageLabels {
  /** Formats `code` according to the chosen naming convention; falls back to `code` when unknown. */
  static format(code: string, names: ILanguagesSettings['names'], readerLang: string): string {
    const inLang = names === 'native' ? code : names === 'reader' ? readerLang : 'en';
    try {
      const name = new Intl.DisplayNames([inLang], { type: 'language' }).of(code);
      return name ? name.charAt(0).toLocaleUpperCase(inLang) + name.slice(1) : code;
    } catch {
      // fallback: Intl.DisplayNames rejects unsupported or malformed tags; show the raw code instead
      return code;
    }
  }
}

/** @deprecated Use `LanguageLabels.format(code, names, readerLang)` instead. */
export function languageName(code: string, names: ILanguagesSettings['names'], readerLang: string): string {
  return LanguageLabels.format(code, names, readerLang);
}
