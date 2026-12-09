import { useCallback, useSyncExternalStore } from 'react';
import { SingleDiToken } from '@mosetta/di';
import { PARENT_DI_TOKEN } from '@mosetta/runtime/client';
import { useDi } from './di';
import { ReactBindingError } from '../errors';

// The `.editor.tsx` facet contract: the HOST owns the draft of the edited node's settings, the
// facet form reads it and mutates through `update(patch)` (shallow merge). Save and validation
// stay host-side — a facet never talks to the content API itself.
//
// The draft crosses the mount boundary through the PARENT container (IMountOptions.parentDi →
// PARENT_DI_TOKEN): the workbench registers the store under this token in ITS OWN container, and
// the form reads it through the door. Tokens are string-keyed, so a form built against another
// copy of the packages — or another binding entirely — resolves the same name. What follows is
// this binding's reader; another binding writes its own.
export const SETTINGS_DRAFT_TOKEN = new SingleDiToken<ISettingsDraftContract>('@mosetta/react/settings-draft');

/** how one setting stands against references (see useSettingsBinding) */
export interface IFieldBinding {
  /** the provider this field reads from; null while it holds a literal */
  readonly provider: string | null;
  /** the providers this node can reach — what the field could be bound to */
  readonly providers: readonly string[];
}

/**
 * The draft as the HOST provides it: a store, in the shape everything else in this codebase uses.
 * The snapshot carries settings with references RESOLVED, and `update` of a field bound to a
 * provider writes through to the provider — a form edits values, never references. The optional
 * members are the reference-aware part; a host that knows no references leaves them out.
 */
/** a key a provider's scope references, and what reads it */
export interface IScopeEntry {
  readonly key: string;
  /** the block and its setting: `heading · text` */
  readonly role: string;
  /** the nodes that read it — where to point the author (a host that does not tell leaves it out) */
  readonly nodes?: readonly string[];
}

/** a page's words about itself, in one language */
export interface IPageMetaWordsShape {
  readonly title?: string;
  readonly description?: string;
}

/** what a provider's form may read of the page's meta */
export interface IPageMetaShape extends IPageMetaWordsShape {
  readonly i18n?: Readonly<Record<string, IPageMetaWordsShape>>;
}

export interface ISettingsDraftContract<TSettings = Record<string, unknown>> {
  snapshot(): TSettings;
  subscribe(listener: () => void): () => void;
  update(patch: Partial<TSettings>): void;
  binding?(field: string): IFieldBinding;
  /**
   * The field becomes a reference to `provider`: to `key` when given (a value picked from what the
   * provider offers), otherwise to a fresh key holding the field's current value.
   */
  bind?(field: string, provider: string, key?: string): void;
  /** the field becomes a literal again, holding the value it showed in the original */
  unbind?(field: string): void;
  /**
   * For a PROVIDER's own form: every literal a block in its scope declares `bindable` becomes a
   * reference to it. Resolves with how many fields were bound.
   */
  bindScope?(): Promise<number>;
  /**
   * For a PROVIDER's own form: the keys of its values that some block in its scope references.
   * `providerId` names another provider node than the one the draft is about — a provider's
   * chrome in the canvas, which lives beside whatever is selected: the node of the page in the
   * canvas being worked in, wherever the last pick happened.
   */
  usedKeys?(providerId?: string): readonly string[];
  /**
   * For a PROVIDER's own form: the keys its scope references, in the page's order, each with what
   * reads it (`heading · text`) — what a translator is told about each string
   */
  outline?(providerId?: string): readonly IScopeEntry[];
  /** a node pointed at from a form (a list of what reads a value): the editor lights it up; null — none */
  hover?(nodeId: string | null): void;
  /**
   * The meta of the page being edited — null when the document is no page (a prefab). With
   * `providerId` (a provider's chrome asking): the page in the canvas being worked in.
   */
  pageMeta?(providerId?: string): IPageMetaShape | null;
  /** the page's title and description in other languages, by language code — one undoable step */
  setPageMetaWords?(byLang: Readonly<Record<string, IPageMetaWordsShape>>): void;
  /** the id of the node the draft is about right now — a long operation checks it did not move */
  node?(): string | null;
}

/** the draft as a FORM consumes it — unchanged, so no facet had to be touched */
export interface ISettingsDraft<TSettings = Record<string, unknown>> {
  readonly draft: TSettings;
  update(patch: Partial<TSettings>): void;
}

export function useSettingsDraft<TSettings>(): ISettingsDraft<TSettings> {
  const parent = useDi(PARENT_DI_TOKEN);
  const contract = parent?.hasByToken(SETTINGS_DRAFT_TOKEN)
    ? (parent.getByToken(SETTINGS_DRAFT_TOKEN) as ISettingsDraftContract<TSettings>)
    : undefined;
  if (!contract) {
    throw new ReactBindingError({
      appErrorType: 'REACT_SETTINGS_DRAFT_MISSING',
      message: 'useSettingsDraft: no parent application provides a settings draft (an editor facet is mounted BY a workbench, which registers the draft in its own container)',
    });
  }
  const snapshot = useCallback(() => contract.snapshot(), [contract]);
  const draft = useSyncExternalStore(contract.subscribe, snapshot, snapshot);
  return { draft, update: contract.update };
}
