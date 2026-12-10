// Page metadata and icon controls rendered inside the settings popover for page roots.
import { useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { EditingSession } from '@mosetta/content';
import type { IPageMeta } from '@mosetta/content';
import { parseLanguages } from '@mosetta/content/i18n';
import { Errors } from '@mosetta/core';
import { useServerAction, useServerActionCall } from '@mosetta/react/server-action';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { EditorRequestError } from '../../src/errors';
import { INSPECTOR_TAB_ATTRIBUTE } from '../canvas/settingsTabs';
import type { TSettingsTab } from '../canvas/settingsTabs';
import { ProjectInfoStore } from '../workbench/projectInfo';
import { projectConfigToken, setSiteIconToken } from './contentCommon';

type TMetaFieldKey = 'title' | 'description' | 'image' | 'icon' | 'date' | 'category';

/** a section of the editor's own settings, under the tab of the popover it belongs to */
export function SettingsSection({ tab, children }: { tab: TSettingsTab; children: ReactNode }): ReactElement {
  return (
    <div {...{ [INSPECTOR_TAB_ATTRIBUTE]: tab }}
         className="settings__section">
      {children}
    </div>
  );
}

/**
 * What the page's icon field means: empty, the page wears the project's icon — which is every
 * page's; set, this page wears its own, and one click makes it every page's (the project's).
 */
function PageIconHint({ icon }: { icon: string | null }): ReactElement {
  const [said, setSaid] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const set = useServerActionCall(setSiteIconToken);
  if (!icon) return <span className="settings__meta-label">Every page wears the project&apos;s icon unless it names its own — set the project&apos;s on Home.</span>;
  const everyPage = async (): Promise<void> => {
    setWorking(true);
    setSaid(null);
    try {
      // the picture is copied into the site's own keeping: the page's field may be emptied after
      const answer = await set({ url: icon });
      if (!answer.ok) throw new EditorRequestError(answer.message, 400);
      ProjectInfoStore.announceIcon(answer.icon);
      setSaid('Every page wears it now — the project\'s icon. Empty this field to follow the project\'s from now on.');
    } catch (caught) {
      setSaid(Errors.toError(caught).message);
    } finally {
      setWorking(false);
    }
  };
  return (
    <span className="settings__meta-icon"
          data-test-id="settings-meta-icon-hint">
      <img className="settings__meta-icon-picture"
           src={icon}
           width={20}
           height={20}
           alt="" />
      <button type="button"
              className="settings__meta-icon-every"
              data-test-id="settings-meta-icon-every"
              disabled={working}
              onClick={() => void everyPage()}>
        {working ? 'Setting…' : 'Make it every page\'s icon'}
      </button>
      {said ? <span className="settings__meta-label">{said}</span> : null}
    </span>
  );
}

function MetaFieldInput({ fieldKey, label, placeholder, type = 'text', meta, words, lang, session }: {
  fieldKey: TMetaFieldKey;
  label: string;
  placeholder: string;
  type?: string;
  meta: IPageMeta;
  words: { readonly title?: string; readonly description?: string } | null;
  lang: string | null;
  session: EditingSession;
}): ReactElement {
  const own = meta[fieldKey];
  const value = words ? words[fieldKey as 'title' | 'description'] : own;
  return (
    <label className="settings__meta-field">
      <span className="settings__meta-label">{label}</span>
      <input className="settings__meta-input"
             type={type}
             data-test-id={`settings-meta-${fieldKey}`}
             data-field={fieldKey}
             value={typeof value === 'string' ? value : ''}
             // in a translation the original shows through — what the reader gets while it is empty
             placeholder={words && typeof own === 'string' && own ? own : placeholder}
             onChange={(e) => (lang
               ? session.setPageMetaWords({ [lang]: { [fieldKey]: e.target.value } })
               : session.setPageMeta({ [fieldKey]: e.target.value }))} />
    </label>
  );
}

/**
 * The page's own words: title, description, cover and date. They ride in the document (versioned
 * with it), feed the head, the article lists and the share card. A field emptied leaves the doc.
 */
export function PageMetaForm({ session, meta }: { session: EditingSession; meta: IPageMeta }): ReactElement {
  const config = useServerAction({ token: projectConfigToken, input: {} });
  const { languages, defaultLanguage } = parseLanguages(config.isSuccess() && config.serverData.ok ? config.serverData.config : null);
  const [picked, setPicked] = useState<string | null>(null);
  const lang = picked && picked !== defaultLanguage && languages.includes(picked) ? picked : null;
  const words = lang ? meta.i18n?.[lang] ?? {} : null;
  const shared = { meta, words, lang, session };
  return (
    <div className="settings__meta"
         data-test-id="settings-meta"
         data-meta-lang={lang ?? defaultLanguage}>
      <div className="settings__target">Page</div>
      {languages.length > 1 ? (
        <div className="settings__lang">
          <Select className="settings__lang-select"
                  ariaLabel="Language of the page's words"
                  testId="settings-meta-lang"
                  searchable
                  value={lang ?? ''}
                  options={[
                    { value: '', label: `${defaultLanguage}\u00A0· original` },
                    ...languages.filter((l) => l !== defaultLanguage).map((l) => ({
                      value: l,
                      label: `${l}${meta.i18n?.[l] ? '' : '\u00A0· not translated'}`,
                    })),
                  ]}
                  onChange={(next) => setPicked(next || null)} />
        </div>
      ) : null}
      <MetaFieldInput fieldKey="title"
                      label="Title"
                      placeholder="what the tab and the list show"
                      {...shared} />
      <MetaFieldInput fieldKey="description"
                      label="Description"
                      placeholder="one or two sentences"
                      {...shared} />
      {lang ? (
        <span className="settings__meta-label">The cover, the date and the category are the same in every language</span>
      ) : (
        <>
          <MetaFieldInput fieldKey="image"
                          label="Cover image URL"
                          placeholder="https://…"
                          {...shared} />
          <MetaFieldInput fieldKey="icon"
                          label="Icon URL"
                          placeholder="empty: the project's icon"
                          {...shared} />
          <PageIconHint icon={meta.icon ?? null} />
          <MetaFieldInput fieldKey="date"
                          label="Date"
                          placeholder=""
                          type="date"
                          {...shared} />
          <MetaFieldInput fieldKey="category"
                          label="Category"
                          placeholder="a key: english_grammar"
                          {...shared} />
          <label className="settings__meta-flag"
                 data-tooltip="Search engines will not show this page: it gets robots noindex and stays out of the sitemap">
            <input type="checkbox"
                   data-test-id="settings-meta-noindex"
                   checked={meta.noindex === true}
                   onChange={(e) => session.setPageMeta({ noindex: e.target.checked })} />
            <span className="settings__meta-label">Hide from search engines</span>
          </label>
        </>
      )}
    </div>
  );
}
