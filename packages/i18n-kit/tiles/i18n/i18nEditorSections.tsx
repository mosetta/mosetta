import { useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import {
  useEditorSubject,
  useEditorSubjectId,
  useEditorView,
  useProjectConfig,
  useProviderScope,
} from '@mosetta/react/editor';
import type { IProviderScope } from '@mosetta/react/editor';
import { parseLanguages } from '@mosetta/content/i18n';
import { LanguageFlags } from './flags';
import { I18N_PROVIDER } from './i18nCommon';
import type { II18nSettings, II18nView } from './i18nCommon';
import { I18nEditorModel } from './i18nEditorModel';
import type { II18nUntranslatedItem } from './i18nEditorModel';

function noSubscription(): () => void {
  return () => undefined;
}

export function useProjectLanguages(): ReturnType<typeof parseLanguages> {
  return parseLanguages(useProjectConfig());
}

/**
 * Re-reads the scope whenever the document changes — a block placed, a text edited anywhere in
 * it: the counts of what is untranslated follow every edit, not only this block's own.
 */
export function useScopeRevision(scope: IProviderScope | null): string {
  return useSyncExternalStore(scope?.subscribe ?? noSubscription, () => {
    if (!scope) return '';
    const page = scope.page();
    return `${scope.usedKeys().join('\n')}\u0000${JSON.stringify(page?.meta ?? null)}`;
  });
}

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

export function LanguageSwitch(): ReactElement | null {
  const view = useEditorView<II18nView>(I18N_PROVIDER);
  const { languages, defaultLanguage } = useProjectLanguages();
  const subject = useEditorSubject<II18nSettings>();
  const scope = useProviderScope(useEditorSubjectId() ?? undefined);
  useScopeRevision(scope);
  if (!view || languages.length < 2) return null;

  const targetLangs = languages.filter((code) => code !== defaultLanguage);
  const { byLang: missing, texts } = subject && scope
    ? I18nEditorModel.missingByLanguage({ settings: subject, keys: scope.usedKeys(), page: scope.page(), langs: targetLangs })
    : { byLang: {} as Record<string, number>, texts: 0 };

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
      <select aria-label="Language being edited"
              data-test-id="i18n-language"
              value={view.view?.lang ?? ''}
              onChange={(e) => view.set(e.target.value ? { lang: e.target.value } : null)}
              style={{ font: 'inherit', border: 0, backgroundColor: 'transparent' }}>
        <option value="">{`${LanguageFlags.of(defaultLanguage)} ${defaultLanguage} · original`}</option>
        {targetLangs.map((code) => (
          <option key={code}
                  value={code}>
            {`${LanguageFlags.of(code)} ${code}${missing[code] ? ` · ⚠ ${missing[code]}` : ''}`}
          </option>
        ))}
      </select>
      {texts ? (
        <span data-test-id="i18n-missing-badge"
              title={`${texts} ${texts === 1 ? 'text is' : 'texts are'} not translated into every language — the i18n block's settings list them`}
              style={{ color: '#d97706', fontWeight: 600, whiteSpace: 'nowrap' }}>
          ⚠ {texts}
        </span>
      ) : null}
    </span>
  );
}

interface ILanguageCellStateProps {
  readonly lang: string;
  readonly original: boolean;
  readonly busyHere: boolean;
  readonly missing: number;
  readonly disabled: boolean;
  readonly onTranslate: (lang: string) => void;
}

function LanguageCellState({
  lang,
  original,
  busyHere,
  missing,
  disabled,
  onTranslate,
}: ILanguageCellStateProps): ReactElement {
  if (original) {
    return <span className="i18n-cell__state i18n-cell__state--original">original</span>;
  }
  if (busyHere) {
    return (
      <span className="i18n-cell__state i18n-cell__state--busy"
            aria-label={`Translating into ${lang}`}>
        translating…
      </span>
    );
  }
  if (missing > 0) {
    return (
      <button type="button"
              className="i18n-cell__state i18n-cell__state--missing"
              data-test-id="i18n-translate-one"
              title={`${missing} ${missing === 1 ? 'text is' : 'texts are'} not in ${lang} yet — translate them`}
              aria-label={`Translate into ${lang}`}
              disabled={disabled}
              onClick={() => onTranslate(lang)}>
        {WarningIcon}
        {missing}
      </button>
    );
  }
  return (
    <span className="i18n-cell__state i18n-cell__state--done"
          title={`Everything is in ${lang}`}
          aria-label="Translated">
      {CheckIcon}
    </span>
  );
}

export interface ILanguageGridProps {
  readonly grid: readonly string[];
  readonly defaultLanguage: string;
  readonly shown: string;
  readonly canPick: boolean;
  readonly busy: boolean;
  readonly canTranslate: boolean;
  readonly translating: readonly string[];
  readonly missingOf: (lang: string) => number;
  readonly onPick: (lang: string | null) => void;
  readonly onTranslate: (lang: string) => void;
}

export function LanguageGrid({
  grid,
  defaultLanguage,
  shown,
  canPick,
  busy,
  canTranslate,
  translating,
  missingOf,
  onPick,
  onTranslate,
}: ILanguageGridProps): ReactElement {
  return (
    <div className="i18n-grid"
         role="radiogroup"
         aria-label="Language being edited"
         data-test-id="i18n-grid">
      {grid.map((lang) => {
        const original = lang === defaultLanguage;
        const missing = original ? 0 : missingOf(lang);
        const picked = shown === lang;
        const cellClass = `i18n-cell${picked ? ' i18n-cell--picked' : ''}${original ? ' i18n-cell--original' : ''}`;
        return (
          <div key={lang}
               className={cellClass}
               data-i18n-lang={lang}
               data-missing={missing}
               data-original={original || undefined}>
            <button type="button"
                    role="radio"
                    aria-checked={picked}
                    className="i18n-cell__pick"
                    data-test-id="i18n-pick"
                    title={original ? `${lang} — the original; edit the page in it` : `Edit the page in ${lang}`}
                    disabled={!canPick}
                    onClick={() => onPick(original ? null : lang)}>
              <span className="i18n-cell__flag"
                    aria-hidden="true">
                {LanguageFlags.of(lang)}
              </span>
              <span className="i18n-cell__code">{lang}</span>
            </button>
            <LanguageCellState lang={lang}
                               original={original}
                               busyHere={translating.includes(lang)}
                               missing={missing}
                               disabled={busy || !canTranslate}
                               onTranslate={onTranslate} />
          </div>
        );
      })}
    </div>
  );
}

export interface IUntranslatedPanelProps {
  readonly items: readonly II18nUntranslatedItem[];
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onHover: (nodeId: string | null) => void;
}

export function UntranslatedPanel({ items, open, onToggle, onHover }: IUntranslatedPanelProps): ReactElement | null {
  if (!items.length) return null;
  return (
    <div className="i18n-untranslated">
      <button type="button"
              className="i18n-untranslated__chip"
              data-test-id="i18n-untranslated"
              aria-expanded={open}
              onClick={onToggle}>
        {WarningIcon}
        {`${items.length} ${items.length === 1 ? 'text' : 'texts'} not translated`}
      </button>
      {open ? (
        <div className="i18n-untranslated__card">
          <ul className="i18n-untranslated__list"
              data-test-id="i18n-untranslated-list"
              onPointerLeave={() => onHover(null)}>
            {items.map((item) => (
              <li key={item.key}
                  className="i18n-untranslated__item"
                  data-untranslated-key={item.key}
                  onPointerEnter={() => onHover(item.nodes[0] ?? null)}>
                <span className="i18n-untranslated__role">{item.role}</span>
                <span className="i18n-untranslated__text">{item.text || '—'}</span>
                <span className="i18n-untranslated__langs"
                      title={`Not in ${item.langs.join(', ')} yet`}>
                  {I18nEditorModel.formatFlags(item.langs)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
