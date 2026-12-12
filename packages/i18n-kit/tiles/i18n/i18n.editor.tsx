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

import { useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import {
  BlockInspector,
  defineEditorSide,
  PageInspector,
  useEditorView,
  useProviderScope,
  useSettingsDraft,
} from '@mosetta/react/editor';
import { editorForm, FormLabel, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import './i18n.editor.css';
import { LanguageFlags } from './flags';
import { I18N_PROVIDER, I18nCatalog } from './i18nCommon';
import type { II18nSettings, II18nView } from './i18nCommon';
import { I18nEditorModel } from './i18nEditorModel';
import { LanguageGrid, LanguageSwitch, UntranslatedPanel, useProjectLanguages, useScopeRevision } from './i18nEditorSections';
import { I18nTranslator } from './i18nTranslator';
import type { ITranslateProgress } from './i18nTranslator';

const INSTRUCTIONS_STYLE = {
  font: 'inherit',
  fontSize: '13px',
  width: '100%',
  boxSizing: 'border-box' as const,
  padding: '6px 10px',
  border: '1px solid #e4e4e7',
  borderRadius: '6px',
  background: 'transparent',
  resize: 'vertical' as const,
};

interface ITranslateControlsProps {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly progress: ITranslateProgress | null;
  readonly status: string | null;
  readonly onTranslateAll: () => void;
}

function TranslateControls({ busy, disabled, progress, status, onTranslateAll }: ITranslateControlsProps): ReactElement {
  const buttonLabel = busy
    ? `Translating…${progress?.of ? ` ${progress.done}/${progress.of}` : ''}`
    : 'Translate all';
  return (
    <>
      <button type="button"
              className={editorForm.button}
              data-test-id="i18n-translate"
              disabled={disabled}
              onClick={onTranslateAll}>
        {buttonLabel}
      </button>
      {status ? (
        <Text size="sm"
              tone="muted"
              data-test-id="i18n-status">
          {status}
        </Text>
      ) : null}
    </>
  );
}

interface IOtherSettingsProps {
  readonly defaultLanguage: string;
  readonly languages: readonly string[];
  readonly onChange: (lang: string) => void;
}

function DefaultLanguageTab({ defaultLanguage, languages, onChange }: IOtherSettingsProps): ReactElement {
  const options = languages.includes(defaultLanguage) ? languages : [defaultLanguage, ...languages];
  return (
    <BlockInspector tab="other">
      <FormLabel>Original language</FormLabel>
      <select className={editorForm.select}
              data-field="defaultLanguage"
              value={defaultLanguage}
              onChange={(e) => onChange(e.target.value)}>
        {options.map((code) => (
          <option key={code}
                  value={code}>
            {`${LanguageFlags.of(code)} ${code}`}
          </option>
        ))}
      </select>
    </BlockInspector>
  );
}

function I18nForm(): ReactElement {
  const { draft, update } = useSettingsDraft<II18nSettings>();
  const scope = useProviderScope();
  const view = useEditorView<II18nView>(I18N_PROVIDER);
  const { languages } = useProjectLanguages();
  const [busy, setBusy] = useState(false);
  const [translating, setTranslating] = useState<readonly string[]>([]);
  const [progress, setProgress] = useState<ITranslateProgress | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  useScopeRevision(scope);

  const keys = scope?.usedKeys() ?? [];
  const page = scope?.page() ?? null;
  const targets = languages.filter((code) => code !== draft.defaultLanguage);
  const grid = I18nEditorModel.orderedGridLanguages(draft.defaultLanguage, languages);
  const shown = view?.view?.lang ?? draft.defaultLanguage;
  const untranslated = scope
    ? I18nEditorModel.collectUntranslated({ draft, outline: scope.outline(), page, targets })
    : [];

  async function translate(langs: readonly string[]): Promise<void> {
    if (!scope || busy || langs.length === 0) return;
    setBusy(true);
    setTranslating(langs);
    setStatus(null);
    try {
      const summary = await new I18nTranslator().translateScope({
        scope,
        langs,
        updateValues: (values) => update({ values }),
        onProgress: setProgress,
      });
      setStatus(summary);
    } catch (caught) {
      setStatus(Errors.toError(caught).message);
    } finally {
      setBusy(false);
      setTranslating([]);
      setProgress(null);
    }
  }

  function missingOf(lang: string): number {
    return I18nCatalog.missingIn(draft, keys, lang).length + I18nEditorModel.metaMissingIn(page, lang).length;
  }

  return (
    <div className="dui-root"
         data-test-id="i18n-form">
      <Text size="sm"
            tone="muted">
        {`${keys.length} ${keys.length === 1 ? 'text' : 'texts'} linked to this block`}
      </Text>
      <LanguageGrid grid={grid}
                    defaultLanguage={draft.defaultLanguage}
                    shown={shown}
                    canPick={Boolean(view)}
                    busy={busy}
                    canTranslate={Boolean(scope)}
                    translating={translating}
                    missingOf={missingOf}
                    onPick={(lang) => view?.set(lang ? { lang } : null)}
                    onTranslate={(lang) => void translate([lang])} />
      <UntranslatedPanel items={untranslated}
                         open={listOpen}
                         onToggle={() => setListOpen((open) => !open)}
                         onHover={(nodeId) => scope?.hover(nodeId)} />
      <TranslateControls busy={busy}
                         disabled={busy || !scope || !targets.length}
                         progress={progress}
                         status={status}
                         onTranslateAll={() => void translate(targets)} />
      <FormLabel>Notes for the translator</FormLabel>
      <textarea value={draft.instructions ?? ''}
                rows={3}
                data-field="instructions"
                aria-label="Notes for the translator"
                placeholder="What to keep in the original, the tone, the terms: “Keep the English example sentences in English.”"
                style={INSTRUCTIONS_STYLE}
                onChange={(e) => update({ instructions: e.target.value || undefined })} />
      <DefaultLanguageTab defaultLanguage={draft.defaultLanguage}
                          languages={languages}
                          onChange={(defaultLanguage) => update({ defaultLanguage })} />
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
