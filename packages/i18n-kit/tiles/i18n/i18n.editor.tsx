/**
 * @topic Editing a language
 *
 * In a project with several languages a switch sits in the canvas corner: which language the
 * author is editing. With one picked, every text linked to the block shows and writes that
 * language, in the forms and in the preview; with none, the original. The switch warns per
 * language how many texts it still lacks. The block's own form shows the languages as a grid,
 * each with its flag: the original marked, the one being edited picked by a click, a check where
 * everything is in that language and a count where it is not. The original language sits under
 * Other — changing it changes what every translation is made from, and is rarely needed. With one
 * language in the project the switch is hidden and there is nothing to translate.
 */

/**
 * @topic Translating
 *
 * A click on a language's count translates that language; "Translate all" fills every one. Either
 * first links every translatable text in the block's reach to it — a text still holding its own
 * words becomes a value keyed after its block's id and, for a setting other than `text`, the
 * setting (`hero-title`, `hero-image.alt`; `t1`, `t2`… without a block to name) — then sends
 * what is missing to the host's translator in short requests side by side, each text with what
 * shows it (a heading, a button), the page's title and description, and the author's notes from
 * `instructions`. The page's own title and description are translated too, into the page's meta,
 * so article lists and search results show them in the reader's language. What comes back is
 * written only where nothing stands yet: a text typed meanwhile is kept, and a failed request
 * leaves its texts for the next "Translate". The form lists what is not translated yet, text by
 * text, and pointing at a line lights up the block that shows it. Only settings declared as
 * translatable text are linked — an address, a colour or a count never, even when it holds words.
 */

// The i18n block in the editor, in two places.
// - `chrome` — the canvas corner: which language the author is editing. The choice is the
//   editor's view of this provider; every text bound to i18n shows and writes that language, in
//   the forms and in the preview.
// - `settings` — the block's own form: the languages as a grid — each with its flag, the original
//   marked, the one being edited picked by a click, a green check where the translation is
//   complete and a yellow triangle where it is not (a click on it translates that language) —
//   then "Translate all", the author's notes for the translator, and, under Other, the original
//   language. Translating links every text a block on the page declares translatable to this
//   block, and fills the missing languages — the page's own title and description among them —
//   by the host's translator, which gets the strings in the page's order, each with what shows
//   it, and what the page is about.
import { useState, useSyncExternalStore } from 'react';
import {
  BlockInspector,
  defineEditorSide,
  PageInspector,
  useEditorSubject,
  useEditorSubjectId,
  useEditorView,
  useProjectConfig,
  useProviderScope,
  useSettingsDraft,
} from '@mosetta/react';
import type { IProviderScope } from '@mosetta/react';
import { editorForm, FormLabel, Text } from '@mosetta/ui';
import { parseLanguages, TRANSLATE_PATH } from '@mosetta/content/i18n';
import type { ITranslateContext, ITranslateItem, ITranslateResponse } from '@mosetta/content/i18n';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import './i18n.editor.css';
import { flagOf } from './flags';
import { I18N_PROVIDER, missingIn, pooled } from './i18nCommon';
import type { II18nSettings, II18nView, TByLanguage } from './i18nCommon';

/**
 * How many texts go to the translator in one request, and how many requests run at once. A chat
 * model's time is what it writes: a request of 40 texts took ~30 s, so a page in eight languages
 * one request after another took minutes. Shorter requests side by side take about one's time.
 */
const BATCH = 20;
const AT_ONCE = 8;

function useLanguages() {
  return parseLanguages(useProjectConfig());
}

const noSubscription = () => () => undefined;

/**
 * Re-reads the scope whenever the document changes — a block placed, a text edited anywhere in
 * it: the counts of what is untranslated follow every edit, not only this block's own.
 */
function useScopeRevision(scope: IProviderScope | null): string {
  return useSyncExternalStore(scope?.subscribe ?? noSubscription, () => {
    if (!scope) return '';
    const page = scope.page();
    return `${scope.usedKeys().join('\n')}\u0000${JSON.stringify(page?.meta ?? null)}`;
  });
}

/** the page's own words a translation fills, with what they are to a reader */
const META_WORDS = [
  { word: 'title', role: 'page title (the browser tab, search results, article lists)' },
  { word: 'description', role: 'page description (search results, article lists, share cards)' },
] as const;

type TMetaWord = (typeof META_WORDS)[number]['word'];

/** one string of a language's translation: a value of this block, or a word of the page's meta */
interface IWork {
  readonly target: { readonly key: string } | { readonly word: TMetaWord };
  readonly text: string;
  readonly role?: string;
}

const SERVICES_PATH = '/__mosetta__/services';
const BRAND_RE = /^[a-z][a-z0-9-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const ACTION_RE = /^([a-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9_]*)$/;

interface IServiceWithWorkbench {
  readonly brand?: unknown;
  readonly version?: unknown;
  readonly workbench?: { readonly translate?: unknown };
}

async function resolveTranslateRoute(): Promise<string> {
  try {
    const res = await fetch(SERVICES_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { services?: unknown } | null;
      const services = Array.isArray(body?.services) ? (body.services as readonly IServiceWithWorkbench[]) : [];
      for (const service of services) {
        const brand = typeof service?.brand === 'string' ? service.brand : '';
        const version = typeof service?.version === 'string' ? service.version : '';
        const action = typeof service?.workbench?.translate === 'string' ? ACTION_RE.exec(service.workbench.translate) : null;
        if (action && BRAND_RE.test(brand) && VERSION_RE.test(version)) {
          return `/api/server-action/_ns_${brand}_t_server_n_${action[1]}_v_${version.replaceAll('.', '_')}/${action[2]}`;
        }
      }
    }
  } catch {
    // Fall back to the host's local dev translator endpoint when no service palette is connected.
  }
  return TRANSLATE_PATH;
}

async function translateBatch(
  route: string,
  from: string,
  to: string,
  work: readonly IWork[],
  context: ITranslateContext,
): Promise<string[]> {
  const items: ITranslateItem[] = work.map(({ text, role }, i) => ({ id: String(i), text, ...(role ? { role } : {}) }));
  const res = await fetch(route, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from, to, items, context }),
  });
  const body = (await res.json().catch(() => null)) as (ITranslateResponse & { error?: { code?: string; message?: string } }) | null;
  if (!res.ok || !body || !Array.isArray(body.items)) throw new Error(body?.error?.message ?? body?.error?.code ?? `translate: ${res.status}`);
  const out: string[] = new Array<string>(work.length).fill('');
  for (const item of body.items as readonly { id: unknown; text: unknown }[]) {
    const at = Number(item.id);
    if (Number.isInteger(at) && typeof item.text === 'string') out[at] = item.text;
  }
  return out;
}

type TPage = NonNullable<ReturnType<NonNullable<ReturnType<typeof useProviderScope>>['page']>>;

/** the page's words with an original but nothing in `lang` */
const metaMissingIn = (page: TPage | null, lang: string): TMetaWord[] => (page
  ? META_WORDS.map((m) => m.word).filter((word) => page.meta[word]?.trim() && !page.meta.i18n?.[lang]?.[word]?.trim())
  : []);

/** what the translator is told about the page as a whole */
function contextOf(page: TPage | null, instructions: string | undefined): ITranslateContext {
  const about = page ? [page.meta.title ? `Title: ${page.meta.title}` : '', page.meta.description ? `Description: ${page.meta.description}` : ''].filter(Boolean).join('\n') : '';
  return { ...(about ? { page: about } : {}), ...(instructions?.trim() ? { instructions: instructions.trim() } : {}) };
}

/**
 * What is missing where: per language, the scope's texts — and the page's own words — not in it
 * yet; and how many texts lack at least one language (one new text is one, not one per language).
 */
function missingByLanguage(settings: II18nSettings, keys: readonly string[], page: TPage | null, langs: readonly string[]): { byLang: Record<string, number>; texts: number } {
  const texts = new Set<string>();
  const byLang = Object.fromEntries(langs.map((lang) => {
    const missing = [...missingIn(settings, keys, lang), ...metaMissingIn(page, lang).map((word) => `meta:${word}`)];
    for (const key of missing) texts.add(key);
    return [lang, missing.length];
  }));
  return { byLang, texts: texts.size };
}

function LanguageSwitch() {
  const view = useEditorView<II18nView>(I18N_PROVIDER);
  const { languages, defaultLanguage } = useLanguages();
  const subject = useEditorSubject<II18nSettings>();
  const scope = useProviderScope(useEditorSubjectId() ?? undefined);
  useScopeRevision(scope);
  if (!view || languages.length < 2) return null;
  // what is missing where: a warning beside the switch, and on each language in it
  const { byLang: missing, texts } = subject && scope
    ? missingByLanguage(subject, scope.usedKeys(), scope.page(), languages.filter((l) => l !== defaultLanguage))
    : { byLang: {} as Record<string, number>, texts: 0 };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
      <select aria-label="Language being edited"
              data-test-id="i18n-language"
              value={view.view?.lang ?? ''}
              onChange={(e) => view.set(e.target.value ? { lang: e.target.value } : null)}
              style={{ font: 'inherit', border: 0, backgroundColor: 'transparent' }}>
        <option value="">{`${flagOf(defaultLanguage)} ${defaultLanguage} · original`}</option>
        {languages.filter((l) => l !== defaultLanguage).map((l) => (
          <option key={l}
                  value={l}>{`${flagOf(l)} ${l}${missing[l] ? ` · ⚠ ${missing[l]}` : ''}`}</option>
        ))}
      </select>
      {texts ? (
        <span data-test-id="i18n-missing-badge"
              title={`${texts} ${texts === 1 ? 'text is' : 'texts are'} not translated into every language — the i18n block's settings list them`}
              style={{ color: '#d97706', fontWeight: 600, whiteSpace: 'nowrap' }}>⚠ {texts}</span>
      ) : null}
    </span>
  );
}

/** the flags of the languages a text lacks — a few, then how many more: a row, not a wall of flags */
const FLAGS_SHOWN = 4;
const flagsOf = (langs: readonly string[]): string => [
  ...langs.slice(0, FLAGS_SHOWN).map((lang) => flagOf(lang)),
  ...(langs.length > FLAGS_SHOWN ? [`+${langs.length - FLAGS_SHOWN}`] : []),
].join(' ');

const CheckIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M3.5 8.5l3 3 6-7"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const WarningIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 1.8l6.6 11.6H1.4z"
          fill="currentColor" />
    <path d="M8 6v3.6M8 11.3v.1"
          stroke="#ffffff"
          strokeWidth="1.6"
          strokeLinecap="round" />
  </svg>
);

function I18nForm() {
  const { draft, update } = useSettingsDraft<II18nSettings>();
  const scope = useProviderScope();
  const view = useEditorView<II18nView>(I18N_PROVIDER);
  const { languages } = useLanguages();
  const [busy, setBusy] = useState(false);
  // the languages being translated right now — their cells say so
  const [translating, setTranslating] = useState<readonly string[]>([]);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // the list of what is untranslated, under the grid — open or folded
  const [listOpen, setListOpen] = useState(false);
  useScopeRevision(scope);
  const keys = scope?.usedKeys() ?? [];
  const page = scope?.page() ?? null;
  const targets = languages.filter((l) => l !== draft.defaultLanguage);

  /** fills what is missing in `langs` — every target, or the one whose triangle was pressed */
  const translate = async (langs: readonly string[]) => {
    if (!scope || busy || !langs.length) return;
    setBusy(true);
    setTranslating(langs);
    setStatus(null);
    try {
      const node = scope.node();
      const linked = await scope.bindScope();
      const settings = scope.settings() as unknown as II18nSettings;
      // the page's order, each key with what shows it; a host that tells no order still lists the keys
      const outline = scope.outline();
      const ordered = outline.length ? outline : scope.usedKeys().map((key) => ({ key, role: '' }));
      const roleOf = new Map(ordered.map((e) => [e.key, e.role]));
      const pageNow = scope.page();
      const context = contextOf(pageNow, settings.instructions);
      const filled: Record<string, Record<string, string>> = {};
      const words: Record<string, Partial<Record<TMetaWord, string>>> = {};
      let done = 0;
      // every language's missing texts, in the page's order, cut into requests — all of them run
      // side by side (AT_ONCE at a time); what came back is written even if some failed
      const jobs: { lang: string; batch: IWork[] }[] = [];
      for (const lang of langs) {
        const work: IWork[] = [
          ...metaMissingIn(pageNow, lang).map((word) => ({ target: { word }, text: pageNow!.meta[word]!, role: META_WORDS.find((m) => m.word === word)!.role })),
          ...missingIn(settings, ordered.map((e) => e.key), lang).map((key) => ({ target: { key }, text: settings.values[key][settings.defaultLanguage], role: roleOf.get(key) || undefined })),
        ];
        for (let at = 0; at < work.length; at += BATCH) jobs.push({ lang, batch: work.slice(at, at + BATCH) });
      }
      let finished = 0;
      const route = jobs.length ? await resolveTranslateRoute() : TRANSLATE_PATH;
      setProgress({ done: 0, of: jobs.length });
      const failures = await pooled(jobs, AT_ONCE, async ({ lang, batch }) => {
        try {
          const texts = await translateBatch(route, settings.defaultLanguage, lang, batch, context);
          batch.forEach(({ target }, i) => {
            if (!texts[i].trim()) return;
            if ('key' in target) filled[target.key] = { ...filled[target.key], [lang]: texts[i] };
            else words[lang] = { ...words[lang], [target.word]: texts[i] };
            done += 1;
          });
        } finally {
          finished += 1;
          setProgress({ done: finished, of: jobs.length });
        }
      });
      // the author may have picked another block meanwhile — the draft then speaks for it
      if (scope.node() !== node) throw new Error('the selection moved while translating — nothing was written');
      // merged into the values as they are NOW: a text typed meanwhile is not overwritten
      const latest = scope.settings() as unknown as II18nSettings;
      const values: Record<string, TByLanguage> = { ...latest.values };
      for (const [key, byLang] of Object.entries(filled)) {
        const current = values[key];
        if (!current) continue;
        const additions = Object.fromEntries(Object.entries(byLang).filter(([lang]) => !current[lang]?.trim()));
        values[key] = { ...current, ...additions };
      }
      if (Object.keys(filled).length) update({ values });
      // the page's words likewise: only those still empty
      const pageLatest = scope.page();
      if (pageLatest) {
        const additions: Record<string, Partial<Record<TMetaWord, string>>> = {};
        for (const [lang, byWord] of Object.entries(words)) {
          const fresh = Object.fromEntries(Object.entries(byWord).filter(([word]) => !pageLatest.meta.i18n?.[lang]?.[word as TMetaWord]?.trim()));
          if (Object.keys(fresh).length) additions[lang] = fresh;
        }
        if (Object.keys(additions).length) pageLatest.setWords(additions);
      }
      const failed = failures.length
        ? `; ${failures.length} of ${jobs.length} requests failed (${String((failures[0] as Error)?.message ?? failures[0])}) — Translate again fills the rest`
        : '';
      setStatus(`${linked ? `${linked} linked, ` : ''}${done} translated${failed}`);
    } catch (e) {
      setStatus(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
      setTranslating([]);
      setProgress(null);
    }
  };

  const missingOf = (lang: string) => missingIn(draft, keys, lang).length + metaMissingIn(page, lang).length;
  // what is untranslated, text by text: what shows it, its words, the languages it lacks — the
  // page's own title and description among them
  const untranslated: { key: string; role: string; nodes: readonly string[]; text: string; langs: string[] }[] = [];
  if (scope) {
    for (const entry of scope.outline()) {
      const langs = targets.filter((lang) => missingIn(draft, [entry.key], lang).length > 0);
      if (langs.length) untranslated.push({ key: entry.key, role: entry.role, nodes: entry.nodes ?? [], text: draft.values?.[entry.key]?.[draft.defaultLanguage] ?? '', langs });
    }
    for (const { word } of META_WORDS) {
      const langs = targets.filter((lang) => metaMissingIn(page, lang).includes(word));
      if (langs.length) untranslated.push({ key: `meta:${word}`, role: `page · ${word}`, nodes: [], text: page?.meta[word] ?? '', langs });
    }
  }
  // the original first, then the project's languages in their order
  const grid = [
    ...(draft.defaultLanguage ? [draft.defaultLanguage] : []),
    ...languages.filter((l) => Boolean(l) && l !== draft.defaultLanguage),
  ];
  const shown = view?.view?.lang ?? draft.defaultLanguage;

  return (
    <div className="dui-root"
         data-test-id="i18n-form">
      <Text size="sm"
            tone="muted">{`${keys.length} ${keys.length === 1 ? 'text' : 'texts'} linked to this block`}</Text>
      {/* the languages: a click picks the one the editor shows; a triangle translates its language */}
      <div className="i18n-grid"
           role="radiogroup"
           aria-label="Language being edited"
           data-test-id="i18n-grid">
        {grid.map((lang) => {
          const original = lang === draft.defaultLanguage;
          const missing = original ? 0 : missingOf(lang);
          const picked = shown === lang;
          const busyHere = translating.includes(lang);
          return (
            <div key={lang}
                 className={`i18n-cell${picked ? ' i18n-cell--picked' : ''}${original ? ' i18n-cell--original' : ''}`}
                 data-i18n-lang={lang}
                 data-missing={missing}
                 data-original={original || undefined}>
              <button type="button"
                      role="radio"
                      aria-checked={picked}
                      className="i18n-cell__pick"
                      data-test-id="i18n-pick"
                      title={original ? `${lang} — the original; edit the page in it` : `Edit the page in ${lang}`}
                      disabled={!view}
                      onClick={() => view?.set(original ? null : { lang })}>
                <span className="i18n-cell__flag"
                      aria-hidden="true">{flagOf(lang)}</span>
                <span className="i18n-cell__code">{lang}</span>
              </button>
              {original ? (
                <span className="i18n-cell__state i18n-cell__state--original">original</span>
              ) : busyHere ? (
                <span className="i18n-cell__state i18n-cell__state--busy"
                      aria-label={`Translating into ${lang}`}>translating…</span>
              ) : missing ? (
                <button type="button"
                        className="i18n-cell__state i18n-cell__state--missing"
                        data-test-id="i18n-translate-one"
                        title={`${missing} ${missing === 1 ? 'text is' : 'texts are'} not in ${lang} yet — translate them`}
                        aria-label={`Translate into ${lang}`}
                        disabled={busy || !scope}
                        onClick={() => void translate([lang])}>
                  {WarningIcon}
                  {missing}
                </button>
              ) : (
                <span className="i18n-cell__state i18n-cell__state--done"
                      title={`Everything is in ${lang}`}
                      aria-label="Translated">{CheckIcon}</span>
              )}
            </div>
          );
        })}
      </div>
      {untranslated.length ? (
        <div className="i18n-untranslated">
          <button type="button"
                  className="i18n-untranslated__chip"
                  data-test-id="i18n-untranslated"
                  aria-expanded={listOpen}
                  onClick={() => setListOpen((open) => !open)}>
            {WarningIcon}
            {`${untranslated.length} ${untranslated.length === 1 ? 'text' : 'texts'} not translated`}
          </button>
          {listOpen ? (
            <div className="i18n-untranslated__card">
              <ul className="i18n-untranslated__list"
                  data-test-id="i18n-untranslated-list"
                  onPointerLeave={() => scope?.hover(null)}>
                {untranslated.map((item) => (
                  <li key={item.key}
                      className="i18n-untranslated__item"
                      data-untranslated-key={item.key}
                      // pointing at a text lights up the block that shows it, in the tree and the canvas
                      onPointerEnter={() => scope?.hover(item.nodes[0] ?? null)}>
                    <span className="i18n-untranslated__role">{item.role}</span>
                    <span className="i18n-untranslated__text">{item.text || '—'}</span>
                    <span className="i18n-untranslated__langs"
                          title={`Not in ${item.langs.join(', ')} yet`}>{flagsOf(item.langs)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      <button type="button"
              className={editorForm.button}
              data-test-id="i18n-translate"
              disabled={busy || !scope || !targets.length}
              onClick={() => void translate(targets)}>
        {busy ? `Translating…${progress?.of ? ` ${progress.done}/${progress.of}` : ''}` : 'Translate all'}
      </button>
      {status ? <Text size="sm"
                      tone="muted"
                      data-test-id="i18n-status">{status}</Text> : null}
      <FormLabel>Notes for the translator</FormLabel>
      <textarea value={draft.instructions ?? ''}
                rows={3}
                data-field="instructions"
                aria-label="Notes for the translator"
                placeholder="What to keep in the original, the tone, the terms: “Keep the English example sentences in English.”"
                style={{ font: 'inherit', fontSize: '13px', width: '100%', boxSizing: 'border-box', padding: '6px 10px', border: '1px solid #e4e4e7', borderRadius: '6px', background: 'transparent', resize: 'vertical' }}
                onChange={(e) => update({ instructions: e.target.value || undefined })} />
      {/* the original language changes rarely, and changes what every other one is measured by */}
      <BlockInspector tab="other">
        <FormLabel>Original language</FormLabel>
        <select className={editorForm.select}
                data-field="defaultLanguage"
                value={draft.defaultLanguage}
                onChange={(e) => update({ defaultLanguage: e.target.value })}>
          {(languages.includes(draft.defaultLanguage) ? languages : [draft.defaultLanguage, ...languages]).map((l) => <option key={l}
                                                                                                                              value={l}>{`${flagOf(l)} ${l}`}</option>)}
        </select>
      </BlockInspector>
    </div>
  );
}

export default defineEditorSide({
  preview: 'self',
  Component() {
    return (
      <>
        <BlockInspector><I18nForm /></BlockInspector>
        <PageInspector><LanguageSwitch /></PageInspector>
      </>
    );
  },
});
