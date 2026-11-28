// The i18n block's data and its reference adapter — the same pure functions the page runs while
// rendering and the editor runs on the document. A value is one text in several languages; a
// block's setting references it as `{ "$ref": "i18n/<key>" }`.
import { Errors } from '@mosetta/core';
import type { IRefAdapter, IRefContext, IRefOrigin } from '@mosetta/runtime/client';

/** one text, by language */
export type TByLanguage = Readonly<Record<string, string>>;

export interface II18nSettings {
  /** the language the texts are written in; a missing translation shows it */
  readonly defaultLanguage: string;
  /** key → language → text */
  readonly values: Readonly<Record<string, TByLanguage>>;
  /** the author's notes for the translator: what to keep in the original, the tone, the terms */
  readonly instructions?: string;
}

/** the editor's view of this provider: which language the author is editing (absent — the original) */
export interface II18nView {
  readonly lang: string;
}

export const I18N_PROVIDER = 'i18n';

/**
 * Pure translation catalog operations shared between runtime rendering and editor workflows.
 */
export class I18nCatalog {
  /** The language a reference reads in: the author's choice, else the request's, else the original. */
  static languageOf(settings: II18nSettings, ctx: IRefContext): string {
    const view = ctx.view as Partial<II18nView> | null;
    return view?.lang ?? ctx.route?.lang ?? settings.defaultLanguage;
  }

  /** A key no value holds yet: `t1`, `t2`, … */
  static freshKey(values: Readonly<Record<string, unknown>>): string {
    let max = 0;
    for (const key of Object.keys(values)) {
      const match = /^t(\d+)$/.exec(key);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `t${max + 1}`;
  }

  /**
   * A key no value holds yet, named after where the text comes from — the node, and the setting
   * when it is not the node's text (`hero-title`, `hero-image.alt`). Falls back to `t1`, `t2`, …
   */
  static keyFor(values: Readonly<Record<string, unknown>>, origin?: IRefOrigin): string {
    const base = origin
      ? `${origin.node}${origin.setting === 'text' ? '' : `.${origin.setting}`}`.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 64)
      : '';
    if (!base) return I18nCatalog.freshKey(values);
    if (!(base in values)) return base;
    for (let n = 2; ; n += 1) {
      if (!(`${base}-${n}` in values)) return `${base}-${n}`;
    }
  }

  /** The values a visitor of `lang` can ever read: that language and the original. */
  static valuesFor(settings: II18nSettings, lang: string): II18nSettings {
    const keep = new Set([lang, settings.defaultLanguage]);
    const values: Record<string, TByLanguage> = {};
    for (const [key, byLang] of Object.entries(I18nCatalog.valuesOf(settings))) {
      values[key] = Object.fromEntries(Object.entries(byLang).filter(([code]) => keep.has(code)));
    }
    return { ...settings, values };
  }

  /** The keys (among `keys`) with an original but no text in `lang`. */
  static missingIn(settings: II18nSettings, keys: readonly string[], lang: string): string[] {
    const values = I18nCatalog.valuesOf(settings);
    return keys.filter((key) => Boolean(values[key]?.[settings.defaultLanguage]?.trim() && !values[key]?.[lang]?.trim()));
  }

  /** Runs `job` on every item, at most `limit` at a time; a failed job does not stop the others. */
  static async pooled<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<Error[]> {
    const failures: Error[] = [];
    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        try {
          await job(item);
        } catch (caught) {
          failures.push(Errors.toError(caught));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
    return failures;
  }

  /** Creates the runtime `IRefAdapter` for an i18n provider block. */
  static createRefAdapter(): IRefAdapter<II18nSettings> {
    return {
      read(settings, key, ctx) {
        const byLang = I18nCatalog.valuesOf(settings)[key];
        if (!byLang) return undefined;
        return byLang[I18nCatalog.languageOf(settings, ctx)] || byLang[settings.defaultLanguage] || '';
      },
      write(...args) {
        const [settings, key, value, ctx] = args;
        const lang = I18nCatalog.languageOf(settings, ctx);
        const text = I18nCatalog.textOf(value);
        const byLang = I18nCatalog.valuesOf(settings)[key] ?? {};
        let next: Record<string, string>;
        if (lang === settings.defaultLanguage) {
          // Changing the original drops stale translations so they count as untranslated again.
          next = { [lang]: text };
        } else {
          next = { ...byLang, [lang]: text };
          if (!text) delete next[lang];
        }
        return { ...settings, values: { ...I18nCatalog.valuesOf(settings), [key]: next } };
      },
      list(settings, ctx) {
        return Object.entries(I18nCatalog.valuesOf(settings)).map(([key, byLang]) => {
          const original = byLang[settings.defaultLanguage] ?? '';
          return { key, label: key, value: byLang[I18nCatalog.languageOf(settings, ctx)] || original };
        });
      },
      create(...args) {
        const [settings, value, _ctx, origin] = args;
        const key = I18nCatalog.keyFor(I18nCatalog.valuesOf(settings), origin);
        const text = I18nCatalog.textOf(value);
        return {
          key,
          settings: {
            ...settings,
            values: { ...I18nCatalog.valuesOf(settings), [key]: { [settings.defaultLanguage]: text } },
          },
        };
      },
    };
  }

  private static textOf(value: unknown): string {
    if (typeof value === 'string') return value;
    return typeof value === 'number' ? String(value) : '';
  }

  private static valuesOf(settings: II18nSettings): Readonly<Record<string, TByLanguage>> {
    return settings.values ?? {};
  }
}

export const i18nRefs: IRefAdapter<II18nSettings> = I18nCatalog.createRefAdapter();

/** @deprecated Use `I18nCatalog.languageOf(settings, ctx)` instead. */
export function languageOf(settings: II18nSettings, ctx: IRefContext): string {
  return I18nCatalog.languageOf(settings, ctx);
}

/** @deprecated Use `I18nCatalog.freshKey(values)` instead. */
export function freshKey(values: Readonly<Record<string, unknown>>): string {
  return I18nCatalog.freshKey(values);
}

/** @deprecated Use `I18nCatalog.keyFor(values, origin)` instead. */
export function keyFor(values: Readonly<Record<string, unknown>>, origin?: IRefOrigin): string {
  return I18nCatalog.keyFor(values, origin);
}

/** @deprecated Use `I18nCatalog.valuesFor(settings, lang)` instead. */
export function valuesFor(settings: II18nSettings, lang: string): II18nSettings {
  return I18nCatalog.valuesFor(settings, lang);
}

/** @deprecated Use `I18nCatalog.missingIn(settings, keys, lang)` instead. */
export function missingIn(settings: II18nSettings, keys: readonly string[], lang: string): string[] {
  return I18nCatalog.missingIn(settings, keys, lang);
}

/** @deprecated Use `I18nCatalog.pooled(items, limit, job)` instead. */
export function pooled<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<Error[]> {
  return I18nCatalog.pooled(items, limit, job);
}
