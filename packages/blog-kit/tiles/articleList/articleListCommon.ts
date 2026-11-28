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

export interface ISelectArticleEntriesOptions {
  readonly entries: readonly IArticleListEntry[];
  readonly lang: string;
  readonly category: string;
  readonly limit: number;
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

const SAFE_BACKDROP_SRC_RE = /^(https:\/\/|\/)[^\s"'()\\]+$/;

/**
 * Pure entry localization, filtering, date formatting, and cover-backdrop helpers for `articleList`.
 */
export class ArticleEntries {
  /** The entry as a reader of `lang` sees it: their language's words where the article has them. */
  static localize(entry: IArticleListEntry, lang: string): IArticleListEntry {
    const { i18n, ...own } = entry;
    const words = i18n?.[lang];
    return {
      ...own,
      ...(words?.title?.trim() ? { title: words.title } : {}),
      ...(words?.description?.trim() ? { description: words.description } : {}),
    };
  }

  /** Localizes, filters by category (when non-empty), and caps entries to `limit` (0 = all). */
  static select({ entries, lang, category, limit }: ISelectArticleEntriesOptions): IArticleListEntry[] {
    const localized = entries
      .map((entry) => ArticleEntries.localize(entry, lang))
      .filter((entry) => !category || entry.category === category);
    return limit > 0 ? localized.slice(0, limit) : localized;
  }

  /** Formats an ISO `YYYY-MM-DD` date in the reader's locale; falls back to `iso` on invalid input. */
  static formatDate(iso: string, lang: string): string {
    const date = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return iso;
    try {
      return date.toLocaleDateString(lang, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    } catch {
      // fallback: Intl rejects unsupported locale tags; display the raw ISO date instead
      return iso;
    }
  }

  /** Formats a cover URL as a CSS `url("...")` when it is an `https://` or site-relative path. */
  static backdropCssUrl(src: string): string | undefined {
    return SAFE_BACKDROP_SRC_RE.test(src) ? `url("${src}")` : undefined;
  }
}

/** @deprecated Use `ArticleEntries.localize(entry, lang)` instead. */
export function entryIn(entry: IArticleListEntry, lang: string): IArticleListEntry {
  return ArticleEntries.localize(entry, lang);
}
