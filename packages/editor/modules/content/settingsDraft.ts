// THE DRAFT the workbench exposes to hosted settings forms — registered in the WORKBENCH's own
// container under a named token; the form reads it through the parent-container door
// (PARENT_DI_TOKEN → SETTINGS_DRAFT_TOKEN). One store for the workbench's lifetime, reading
// whatever is selected when asked: selecting another node hands the same store a new subject,
// and a snapshot keeps its identity while nothing changed (the session's documents are
// immutable, so a node's settings object is exactly that).
//
// LANGUAGES: with a language chosen, the form sees the node's words IN THAT LANGUAGE (the
// overlay over the original, the original where nothing is translated yet) and its edits of
// translatable fields land in that language's overlay — the original stays as written. Every
// other field is the node's own, whatever the language. The localized view is memoized per
// (settings, overlay, language), so the form's store contract holds: same input, same object.
import { DiContainer } from '@distrojs/di';
import { EditingSession, findNodeDoc } from '@distrojs/content';
import { localizedSettings, TRANSLATABLE_KEYS } from '@distrojs/content/i18n';
import type { IModuleTreeNodeDoc } from '@distrojs/content';
import { SETTINGS_DRAFT_TOKEN } from '@distrojs/react';

/** the settings of a node that has none — one object, so a snapshot never changes identity */
const NO_SETTINGS: Record<string, unknown> = {};

/** brought into being on first use, like the session — it belongs to the workbench, not a panel */
export function ensureSettingsDraft(di: DiContainer, session: EditingSession): void {
  if (di.hasByToken(SETTINGS_DRAFT_TOKEN)) return;
  let memo: { settings: unknown; i18n: unknown; lang: string; value: Record<string, unknown> } | null = null;
  di.registerValueOfToken(SETTINGS_DRAFT_TOKEN, {
    snapshot: () => {
      const now = session.snapshot();
      const selected = now.doc && now.selectedNodeId ? findNodeDoc(now.doc, now.selectedNodeId) : null;
      if (!selected) return NO_SETTINGS;
      if (!now.lang) return selected.settings ?? NO_SETTINGS;
      const { i18n } = selected as IModuleTreeNodeDoc & { i18n?: unknown };
      if (memo && memo.settings === selected.settings && memo.i18n === i18n && memo.lang === now.lang) return memo.value;
      memo = { settings: selected.settings, i18n, lang: now.lang, value: localizedSettings(selected, now.lang) };
      return memo.value;
    },
    subscribe: session.subscribe,
    update: (patch: Record<string, unknown>) => {
      const now = session.snapshot();
      const selected = now.selectedNodeId;
      if (!selected) return;
      if (!now.lang) {
        session.updateNodeSettings(selected, patch);
        return;
      }
      const words: Record<string, string> = {};
      const own: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(patch)) {
        if (TRANSLATABLE_KEYS.includes(key) && typeof value === 'string') words[key] = value;
        else own[key] = value;
      }
      if (Object.keys(words).length) session.updateNodeI18n(selected, now.lang, words);
      if (Object.keys(own).length) session.updateNodeSettings(selected, own);
    },
  });
}
