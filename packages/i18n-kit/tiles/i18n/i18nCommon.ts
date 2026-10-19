// The i18n block's data and its reference adapter — the same pure functions the page runs while
// rendering and the editor runs on the document. A value is one text in several languages; a
// block's setting references it as `{ "$ref": "i18n/<key>" }`.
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

/** the language a reference reads in: the author's choice, else the request's, else the original */
export function languageOf(settings: II18nSettings, ctx: IRefContext): string {
  const view = ctx.view as Partial<II18nView> | null;
  return view?.lang ?? ctx.route?.lang ?? settings.defaultLanguage;
}

/** a value written through a reference, as text — anything that is not a string is no text */
const textOf = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');

const valuesOf = (settings: II18nSettings): Readonly<Record<string, TByLanguage>> => settings.values ?? {};

/** a key no value holds yet: t1, t2, … */
export function freshKey(values: Readonly<Record<string, unknown>>): string {
  let max = 0;
  for (const key of Object.keys(values)) {
    const n = /^t(\d+)$/.exec(key);
    if (n) max = Math.max(max, Number(n[1]));
  }
  return `t${max + 1}`;
}

/**
 * A key no value holds yet, named after where the text comes from — the node, and the setting
 * when it is not the node's text (`hero-title`, `hero-image.alt`) — so a person recognizes it in
 * a list. Without an origin (or a free name): t1, t2, …
 */
export function keyFor(values: Readonly<Record<string, unknown>>, origin?: IRefOrigin): string {
  const base = origin
    ? `${origin.node}${origin.setting === 'text' ? '' : `.${origin.setting}`}`.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 64)
    : '';
  if (!base) return freshKey(values);
  if (!(base in values)) return base;
  for (let n = 2; ; n += 1) if (!(`${base}-${n}` in values)) return `${base}-${n}`;
}

export const i18nRefs: IRefAdapter<II18nSettings> = {
  read(settings, key, ctx) {
    const byLang = valuesOf(settings)[key];
    if (!byLang) return undefined;
    return byLang[languageOf(settings, ctx)] || byLang[settings.defaultLanguage] || '';
  },
  write(settings, key, value, ctx) {
    const lang = languageOf(settings, ctx);
    const text = textOf(value);
    const byLang = valuesOf(settings)[key] ?? {};
    let next: Record<string, string>;
    if (lang === settings.defaultLanguage) {
      // the ORIGINAL changed: translations of words that no longer exist would lie to their
      // readers without anyone noticing — they go, and the texts count as untranslated again
      next = { [lang]: text };
    } else {
      next = { ...byLang, [lang]: text };
      if (!text) delete next[lang];
    }
    return { ...settings, values: { ...valuesOf(settings), [key]: next } };
  },
  list(settings, ctx) {
    // the key names the value (after the node it was made for); the text is shown once, whole —
    // in the language being edited, the original where that one has none
    return Object.entries(valuesOf(settings)).map(([key, byLang]) => {
      const original = byLang[settings.defaultLanguage] ?? '';
      return { key, label: key, value: byLang[languageOf(settings, ctx)] || original };
    });
  },
  create(settings, value, _ctx, origin) {
    const key = keyFor(valuesOf(settings), origin);
    const text = textOf(value);
    return { key, settings: { ...settings, values: { ...valuesOf(settings), [key]: { [settings.defaultLanguage]: text } } } };
  },
};

/** the values a visitor of `lang` can ever read: that language and the original */
export function valuesFor(settings: II18nSettings, lang: string): II18nSettings {
  const keep = new Set([lang, settings.defaultLanguage]);
  const values: Record<string, TByLanguage> = {};
  for (const [key, byLang] of Object.entries(valuesOf(settings))) {
    values[key] = Object.fromEntries(Object.entries(byLang).filter(([l]) => keep.has(l)));
  }
  return { ...settings, values };
}

/** the keys (among `keys`) with an original but no text in `lang` */
export function missingIn(settings: II18nSettings, keys: readonly string[], lang: string): string[] {
  const values = valuesOf(settings);
  return keys.filter((key) => values[key]?.[settings.defaultLanguage]?.trim() && !values[key]?.[lang]?.trim());
}

/** runs `job` on every item, at most `limit` at a time; a failed job does not stop the others */
export async function pooled<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<unknown[]> {
  const failures: unknown[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await job(item);
      } catch (e) {
        failures.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return failures;
}
