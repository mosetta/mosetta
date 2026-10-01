// The i18n block in the editor, in two places.
// - `chrome` — the canvas corner: which language the author is editing. The choice is the
//   editor's view of this provider; every text bound to i18n shows and writes that language, in
//   the forms and in the preview.
// - `settings` — the block's own form: the original language, what is still untranslated per
//   language, and "Translate": every text a block on the page declares translatable is linked to
//   this block, and the missing languages are filled by the host's translator.
import { useState } from 'react';
import {
  BlockInspector,
  defineEditorModule,
  PageInspector,
  useEditorView,
  useProjectConfig,
  useProviderScope,
  useSettingsDraft,
} from '@mosetta/react';
import { editorForm, Text } from '@mosetta/ui';
import { parseLanguages, TRANSLATE_PATH } from '@mosetta/content/i18n';
import type { ITranslateResponse } from '@mosetta/content/i18n';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { I18N_PROVIDER, missingIn } from './i18nCommon';
import type { II18nSettings, II18nView, TByLanguage } from './i18nCommon';

/** how many texts go to the translator in one request — a chat model's comfortable batch */
const BATCH = 40;

function useLanguages() {
  return parseLanguages(useProjectConfig());
}

function LanguageSwitch() {
  const view = useEditorView<II18nView>(I18N_PROVIDER);
  const { languages, defaultLanguage } = useLanguages();
  if (!view || languages.length < 2) return null;
  return (
    <select aria-label="Language being edited"
            data-test-id="i18n-language"
            value={view.view?.lang ?? ''}
            onChange={(e) => view.set(e.target.value ? { lang: e.target.value } : null)}
            style={{ font: 'inherit', border: 0, backgroundColor: 'transparent' }}>
      <option value="">{defaultLanguage} · original</option>
      {languages.filter((l) => l !== defaultLanguage).map((l) => <option key={l}
                                                                         value={l}>{l}</option>)}
    </select>
  );
}

async function translateBatch(from: string, to: string, texts: readonly string[]): Promise<string[]> {
  const res = await fetch(TRANSLATE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from, to, items: texts.map((text, i) => ({ id: String(i), text })) }),
  });
  const body = (await res.json().catch(() => null)) as (ITranslateResponse & { error?: { code?: string; message?: string } }) | null;
  if (!res.ok || !body || !Array.isArray(body.items)) throw new Error(body?.error?.message ?? body?.error?.code ?? `translate: ${res.status}`);
  const out: string[] = new Array<string>(texts.length).fill('');
  for (const item of body.items as readonly { id: unknown; text: unknown }[]) {
    const at = Number(item.id);
    if (Number.isInteger(at) && typeof item.text === 'string') out[at] = item.text;
  }
  return out;
}

function I18nForm() {
  const { draft, update } = useSettingsDraft<II18nSettings>();
  const scope = useProviderScope();
  const { languages } = useLanguages();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const keys = scope?.usedKeys() ?? [];
  const targets = languages.filter((l) => l !== draft.defaultLanguage);

  const translate = async () => {
    if (!scope || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const node = scope.node();
      const linked = await scope.bindScope();
      const settings = scope.settings() as unknown as II18nSettings;
      const used = scope.usedKeys();
      const filled: Record<string, Record<string, string>> = {};
      let done = 0;
      for (const lang of targets) {
        const todo = missingIn(settings, used, lang);
        for (let at = 0; at < todo.length; at += BATCH) {
          const batch = todo.slice(at, at + BATCH);
          const texts = await translateBatch(settings.defaultLanguage, lang, batch.map((key) => settings.values[key][settings.defaultLanguage]));
          batch.forEach((key, i) => {
            if (!texts[i].trim()) return;
            filled[key] = { ...filled[key], [lang]: texts[i] };
            done += 1;
          });
        }
      }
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
      if (done) update({ values });
      setStatus(`${linked ? `${linked} linked, ` : ''}${done} translated`);
    } catch (e) {
      setStatus(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dui-root"
         data-test-id="i18n-form">
      <Text size="sm">Original language</Text>
      <select className={editorForm.select}
              data-field="defaultLanguage"
              value={draft.defaultLanguage}
              onChange={(e) => update({ defaultLanguage: e.target.value })}>
        {(languages.includes(draft.defaultLanguage) ? languages : [draft.defaultLanguage, ...languages]).map((l) => <option key={l}
                                                                                                                            value={l}>{l}</option>)}
      </select>
      <Text size="sm">{keys.length} linked texts</Text>
      {targets.map((lang) => {
        const missing = missingIn(draft, keys, lang).length;
        return (
          <div key={lang}
               className={editorForm.row}
               data-i18n-lang={lang}
               data-missing={missing}>
            <Text size="sm">{lang}</Text>
            <Text size="sm"
                  tone="muted">{missing ? `${missing} untranslated` : 'complete'}</Text>
          </div>
        );
      })}
      <button type="button"
              className={editorForm.button}
              data-test-id="i18n-translate"
              disabled={busy || !scope || !targets.length}
              onClick={() => void translate()}>
        {busy ? 'Translating…' : 'Translate'}
      </button>
      {status ? <Text size="sm"
                      tone="muted"
                      data-test-id="i18n-status">{status}</Text> : null}
    </div>
  );
}

export default defineEditorModule({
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
