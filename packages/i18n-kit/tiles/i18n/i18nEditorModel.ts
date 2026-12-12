import type { IProviderScope } from '@mosetta/react/editor';
import { LanguageFlags } from './flags';
import { I18nCatalog } from './i18nCommon';
import type { II18nSettings, TByLanguage } from './i18nCommon';

export interface ITranslateContext {
  readonly page?: string;
  readonly instructions?: string;
}

export type TPageHandle = NonNullable<ReturnType<IProviderScope['page']>>;

export const META_WORDS = [
  { word: 'title', role: 'page title (the browser tab, search results, article lists)' },
  { word: 'description', role: 'page description (search results, article lists, share cards)' },
] as const;

export type TMetaWord = (typeof META_WORDS)[number]['word'];

export interface II18nWorkItem {
  readonly target: { readonly key: string } | { readonly word: TMetaWord };
  readonly text: string;
  readonly role?: string;
}

export interface II18nTranslateJob {
  readonly lang: string;
  readonly batch: readonly II18nWorkItem[];
}

export interface II18nMissingSummary {
  readonly byLang: Record<string, number>;
  readonly texts: number;
}

export interface II18nUntranslatedItem {
  readonly key: string;
  readonly role: string;
  readonly nodes: readonly string[];
  readonly text: string;
  readonly langs: readonly string[];
}

export interface II18nOutlineItem {
  readonly key: string;
  readonly role: string;
  readonly nodes?: readonly string[];
}

export interface IMissingByLanguageOptions {
  readonly settings: II18nSettings;
  readonly keys: readonly string[];
  readonly page: TPageHandle | null;
  readonly langs: readonly string[];
}

export interface IBuildJobsOptions {
  readonly settings: II18nSettings;
  readonly ordered: readonly II18nOutlineItem[];
  readonly page: TPageHandle | null;
  readonly langs: readonly string[];
  readonly batchSize?: number;
}

export interface ICollectUntranslatedOptions {
  readonly draft: II18nSettings;
  readonly outline: readonly II18nOutlineItem[];
  readonly page: TPageHandle | null;
  readonly targets: readonly string[];
}

export interface IFormatSummaryOptions {
  readonly linked: number;
  readonly translated: number;
  readonly totalJobs: number;
  readonly failures: readonly Error[];
}

const FLAGS_SHOWN = 4;

/**
 * Pure domain calculations for the i18n editor form and canvas language switch.
 */
export class I18nEditorModel {
  static readonly BATCH_SIZE = 20;

  static readonly CONCURRENCY = 8;

  /** The page's own words with an original but nothing in `lang`. */
  static metaMissingIn(page: TPageHandle | null, lang: string): TMetaWord[] {
    if (!page) return [];
    return META_WORDS
      .map((entry) => entry.word)
      .filter((word) => Boolean(page.meta[word]?.trim() && !page.meta.i18n?.[lang]?.[word]?.trim()));
  }

  /** Builds page and author context passed alongside every translation request. */
  static contextOf(page: TPageHandle | null, instructions: string | undefined): ITranslateContext {
    const about = page
      ? [
        page.meta.title ? `Title: ${page.meta.title}` : '',
        page.meta.description ? `Description: ${page.meta.description}` : '',
      ].filter(Boolean).join('\n')
      : '';
    return {
      ...(about ? { page: about } : {}),
      ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
    };
  }

  /** Counts missing texts per language and unique texts lacking at least one language. */
  static missingByLanguage({ settings, keys, page, langs }: IMissingByLanguageOptions): II18nMissingSummary {
    const texts = new Set<string>();
    const byLang = Object.fromEntries(langs.map((lang) => {
      const missing = [
        ...I18nCatalog.missingIn(settings, keys, lang),
        ...I18nEditorModel.metaMissingIn(page, lang).map((word) => `meta:${word}`),
      ];
      for (const key of missing) texts.add(key);
      return [lang, missing.length];
    }));
    return { byLang, texts: texts.size };
  }

  /** Slices every target language's missing texts and page meta words into translation jobs. */
  static buildJobs({ settings, ordered, page, langs, batchSize = I18nEditorModel.BATCH_SIZE }: IBuildJobsOptions): II18nTranslateJob[] {
    const roleOf = new Map(ordered.map((entry) => [entry.key, entry.role]));
    const keys = ordered.map((entry) => entry.key);
    const jobs: II18nTranslateJob[] = [];

    for (const lang of langs) {
      const metaItems: II18nWorkItem[] = I18nEditorModel.metaMissingIn(page, lang).map((word) => {
        const role = META_WORDS.find((entry) => entry.word === word)?.role;
        return { target: { word }, text: page?.meta[word] ?? '', role };
      });
      const textItems: II18nWorkItem[] = I18nCatalog.missingIn(settings, keys, lang).map((key) => ({
        target: { key },
        text: settings.values[key][settings.defaultLanguage],
        role: roleOf.get(key) || undefined,
      }));
      const work = [...metaItems, ...textItems];
      for (let at = 0; at < work.length; at += batchSize) {
        jobs.push({ lang, batch: work.slice(at, at + batchSize) });
      }
    }
    return jobs;
  }

  /** Merges translated block values into `latest` without overwriting values edited meanwhile. */
  static mergeValues(
    latest: II18nSettings,
    filled: Readonly<Record<string, Readonly<Record<string, string>>>>,
  ): Record<string, TByLanguage> {
    const values: Record<string, TByLanguage> = { ...latest.values };
    for (const [key, byLang] of Object.entries(filled)) {
      const current = values[key];
      if (!current) continue;
      const additions = Object.fromEntries(
        Object.entries(byLang).filter(([lang]) => !current[lang]?.trim()),
      );
      values[key] = { ...current, ...additions };
    }
    return values;
  }

  /** Filters translated page-meta words down to fields still empty on `page`. */
  static mergeMetaWords(
    page: TPageHandle,
    words: Readonly<Record<string, Partial<Record<TMetaWord, string>>>>,
  ): Record<string, Partial<Record<TMetaWord, string>>> {
    const additions: Record<string, Partial<Record<TMetaWord, string>>> = {};
    for (const [lang, byWord] of Object.entries(words)) {
      const fresh = Object.fromEntries(
        Object.entries(byWord).filter(([word]) => !page.meta.i18n?.[lang]?.[word as TMetaWord]?.trim()),
      ) as Partial<Record<TMetaWord, string>>;
      if (Object.keys(fresh).length > 0) additions[lang] = fresh;
    }
    return additions;
  }

  /** Lists untranslated texts and page meta fields with the languages each one lacks. */
  static collectUntranslated({ draft, outline, page, targets }: ICollectUntranslatedOptions): II18nUntranslatedItem[] {
    const items: II18nUntranslatedItem[] = [];
    for (const entry of outline) {
      const langs = targets.filter((lang) => I18nCatalog.missingIn(draft, [entry.key], lang).length > 0);
      if (langs.length > 0) {
        items.push({
          key: entry.key,
          role: entry.role,
          nodes: entry.nodes ?? [],
          text: draft.values?.[entry.key]?.[draft.defaultLanguage] ?? '',
          langs,
        });
      }
    }
    for (const { word } of META_WORDS) {
      const langs = targets.filter((lang) => I18nEditorModel.metaMissingIn(page, lang).includes(word));
      if (langs.length > 0) {
        items.push({ key: `meta:${word}`, role: `page · ${word}`, nodes: [], text: page?.meta[word] ?? '', langs });
      }
    }
    return items;
  }

  /** Orders grid languages with the original language first, followed by the project's targets. */
  static orderedGridLanguages(defaultLanguage: string, languages: readonly string[]): string[] {
    return [
      ...(defaultLanguage ? [defaultLanguage] : []),
      ...languages.filter((code) => Boolean(code) && code !== defaultLanguage),
    ];
  }

  /** Formats a compact row of missing-language flags (`🇩🇪 🇫🇷 +2`). */
  static formatFlags(langs: readonly string[]): string {
    return [
      ...langs.slice(0, FLAGS_SHOWN).map((lang) => LanguageFlags.of(lang)),
      ...(langs.length > FLAGS_SHOWN ? [`+${langs.length - FLAGS_SHOWN}`] : []),
    ].join(' ');
  }

  /** Formats the human-readable status message shown after a translation run. */
  static formatSummary({ linked, translated, totalJobs, failures }: IFormatSummaryOptions): string {
    const failed = failures.length
      ? `; ${failures.length} of ${totalJobs} requests failed (${failures[0].message}) — Translate again fills the rest`
      : '';
    return `${linked ? `${linked} linked, ` : ''}${translated} translated${failed}`;
  }
}
