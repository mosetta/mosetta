import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface IArticleListEntry {
  readonly pattern: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly date: string;
  /** the category the article names in its meta — '' when none */
  readonly category?: string;
  /** the title and description in other languages, by language code */
  readonly i18n?: Readonly<Record<string, { readonly title?: string; readonly description?: string }>>;
}

/** the entry as a reader of `lang` sees it: their language's words where the article has them */
export function entryIn(entry: IArticleListEntry, lang: string): IArticleListEntry {
  const { i18n, ...own } = entry;
  const words = i18n?.[lang];
  return {
    ...own,
    ...(words?.title?.trim() ? { title: words.title } : {}),
    ...(words?.description?.trim() ? { description: words.description } : {}),
  };
}

export interface IArticleListSettings {
  /** articles live under this route prefix */
  readonly prefix: string;
  readonly limit: number;
  /** the link under each card; empty — no link, the title and cover lead to the article */
  readonly readMore: string;
  readonly showDate: boolean;
  /** the cover sits on a blurred copy of itself, filling the card's width */
  readonly coverBackdrop: boolean;
  /** show only the category the reader chose (`?category=<key>`) */
  readonly filterByCategory: boolean;
  /** filled by the server before a render — never edited by hand */
  readonly entries?: readonly IArticleListEntry[];
  /** per-part overrides — the styler (StylerForm edits them, useStyler renders them) */
  readonly styles?: TStyles;
}

export const ARTICLE_LIST_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'List' },
  { name: 'card', label: 'Card' },
  { name: 'cover', label: 'Cover' },
  { name: 'image', label: 'Picture' },
  { name: 'body', label: 'Text box' },
  { name: 'title', label: 'Title' },
  { name: 'date', label: 'Date' },
  { name: 'description', label: 'Description' },
  { name: 'more', label: 'Read more' },
];
