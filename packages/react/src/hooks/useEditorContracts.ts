import { createElement, Fragment, useCallback, useRef, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { SingleDiToken } from '@mosetta/di';
import type { IStyleVariable } from '@mosetta/core';
import { PARENT_DI_TOKEN } from '@mosetta/runtime/client';
import { useDi } from './di';
import { useSettings } from './NodeContext';
import { SETTINGS_DRAFT_TOKEN } from './useSettingsDraft';
import type { IFieldBinding, IPageMetaShape, IPageMetaWordsShape, IScopeEntry, ISettingsDraftContract } from './useSettingsDraft';

// What a workbench exposes to the editor facets it mounts, beside the settings draft — each a
// named token in the workbench's own container, read through the parent door, each optional:
// a facet shown by a host that offers none simply goes without.

/** a field's binding, and the two things a form may do about it */
export interface ISettingsBinding {
  readonly provider: string | null;
  readonly providers: readonly string[];
  bind(provider: string): void;
  unbind(): void;
}

const NO_BINDING: IFieldBinding = { provider: null, providers: [] };

function useDraftContract(): ISettingsDraftContract | null {
  const parent = useDi(PARENT_DI_TOKEN);
  return parent?.hasByToken(SETTINGS_DRAFT_TOKEN) ? parent.getByToken(SETTINGS_DRAFT_TOKEN) : null;
}

/**
 * How `field` of the edited node stands against references — for a form that wants to show it
 * (a "linked to i18n" mark) or change it. Null when the host knows no references.
 */
export function useSettingsBinding(field: string): ISettingsBinding | null {
  const contract = useDraftContract();
  const last = useRef<IFieldBinding>(NO_BINDING);
  const snapshot = useCallback(() => {
    const next = contract?.binding?.(field) ?? NO_BINDING;
    const prev = last.current;
    // the store contract wants a stable object while nothing changed
    if (prev.provider === next.provider && prev.providers.join('|') === next.providers.join('|')) return prev;
    last.current = next;
    return next;
  }, [contract, field]);
  const subscribe = useCallback((listener: () => void) => contract?.subscribe(listener) ?? (() => {}), [contract]);
  const binding = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!contract?.binding) return null;
  return {
    ...binding,
    bind: (provider) => contract.bind?.(field, provider),
    unbind: () => contract.unbind?.(field),
  };
}

/** a PROVIDER form's reach over its scope; null when the host offers none */
export interface IProviderScope {
  bindScope(): Promise<number>;
  usedKeys(): readonly string[];
  /** the provider's settings as they are NOW — after an await, the render's copy is stale */
  settings(): Record<string, unknown>;
  /** the node the draft is about now; a long operation stops when the author picked another */
  node(): string | null;
  /** the referenced keys in the page's order, each with what reads it; empty when the host tells nothing */
  outline(): readonly IScopeEntry[];
  /** the PAGE around the provider: its meta and the way to write its words in other languages; null — no page (a prefab) */
  page(): { meta: IPageMetaShape; setWords(byLang: Readonly<Record<string, IPageMetaWordsShape>>): void } | null;
  /** told whenever the document changes — a block placed, a text edited anywhere in the scope */
  subscribe(listener: () => void): () => void;
  /** light a node up in the editor (a list pointing at what reads a value); null — none */
  hover(nodeId: string | null): void;
}

/**
 * A PROVIDER's reach over its scope: in its own settings form, the provider the form is about;
 * with `providerId`, that provider node — a provider's chrome among the canvas tools, standing
 * beside whatever is selected. Null when the host offers none.
 */
export function useProviderScope(providerId?: string): IProviderScope | null {
  const contract = useDraftContract();
  if (!contract?.bindScope || !contract.usedKeys || !contract.node) return null;
  const { pageMeta, setPageMetaWords } = contract;
  const usedKeys = contract.usedKeys;
  return {
    bindScope: contract.bindScope,
    usedKeys: () => usedKeys(providerId),
    settings: contract.snapshot,
    node: contract.node,
    outline: () => contract.outline?.(providerId) ?? [],
    page: () => {
      const meta = pageMeta?.(providerId) ?? null;
      return meta && setPageMetaWords ? { meta, setWords: setPageMetaWords } : null;
    },
    subscribe: contract.subscribe,
    hover: (nodeId) => contract.hover?.(nodeId),
  };
}

/**
 * The views the editor chose for providers, by provider name — i18n: which language is being
 * edited. Editor state, never document: the canvas previews it, forms read and write through it.
 */
export interface IEditorViewsContract {
  snapshot(): Readonly<Record<string, unknown>>;
  subscribe(listener: () => void): () => void;
  set(name: string, view: unknown): void;
}

export const EDITOR_VIEWS_TOKEN = new SingleDiToken<IEditorViewsContract>('@mosetta/react/editor-views');

const NO_VIEWS: Readonly<Record<string, unknown>> = Object.freeze({});
const NO_SUBSCRIPTION = () => () => {};

/** one provider's view and its setter; null when the host keeps no views */
export function useEditorView<TView>(name: string): { view: TView | null; set(view: TView | null): void } | null {
  const parent = useDi(PARENT_DI_TOKEN);
  const contract = parent?.hasByToken(EDITOR_VIEWS_TOKEN) ? parent.getByToken(EDITOR_VIEWS_TOKEN) : null;
  const snapshot = useCallback(() => contract?.snapshot() ?? NO_VIEWS, [contract]);
  const views = useSyncExternalStore(contract?.subscribe ?? NO_SUBSCRIPTION, snapshot, snapshot);
  if (!contract) return null;
  return { view: (views[name] as TView | undefined) ?? null, set: (view) => contract.set(name, view) };
}

/**
 * The project's content config (`config.json`) as the host read it — which languages its
 * addresses serve, and whatever else a project-wide block wants to know. Null until read, or
 * when the host offers none.
 */
export interface IProjectConfigContract {
  snapshot(): Readonly<Record<string, unknown>> | null;
  subscribe(listener: () => void): () => void;
}

export const EDITOR_PROJECT_CONFIG_TOKEN = new SingleDiToken<IProjectConfigContract>('@mosetta/react/editor-project-config');

export function useProjectConfig(): Readonly<Record<string, unknown>> | null {
  const parent = useDi(PARENT_DI_TOKEN);
  const contract = parent?.hasByToken(EDITOR_PROJECT_CONFIG_TOKEN) ? parent.getByToken(EDITOR_PROJECT_CONFIG_TOKEN) : null;
  const snapshot = useCallback(() => contract?.snapshot() ?? null, [contract]);
  return useSyncExternalStore(contract?.subscribe ?? NO_SUBSCRIPTION, snapshot, snapshot);
}

/**
 * The variables of the themes AROUND the edited node — what its styles may name instead of a
 * literal (`var(--theme-accent)`). Inner themes override outer ones key by key. Empty where no
 * theme is around, or when the host offers none.
 */
export interface IThemeVariablesContract {
  snapshot(): readonly IStyleVariable[];
  subscribe(listener: () => void): () => void;
}

export const EDITOR_THEME_VARIABLES_TOKEN = new SingleDiToken<IThemeVariablesContract>('@mosetta/react/editor-theme-variables');

const NO_VARIABLES: readonly IStyleVariable[] = Object.freeze([]);

export function useThemeVariables(): readonly IStyleVariable[] {
  const parent = useDi(PARENT_DI_TOKEN);
  const contract = parent?.hasByToken(EDITOR_THEME_VARIABLES_TOKEN) ? parent.getByToken(EDITOR_THEME_VARIABLES_TOKEN) : null;
  const snapshot = useCallback(() => contract?.snapshot() ?? NO_VARIABLES, [contract]);
  return useSyncExternalStore(contract?.subscribe ?? NO_SUBSCRIPTION, snapshot, snapshot);
}

/** what an `endpoint` mount is about: the tile's handler, and the address (its URL) it is set for */
export interface IEditorEndpoint {
  readonly handler: string;
  /** where the address answers — null while it has no route yet */
  readonly url: string | null;
}

/** the address an `endpoint` mount is the form of — null anywhere else */
export function useEditorEndpoint(): IEditorEndpoint | null {
  const { handler, url } = useSettings<{ handler?: string; url?: string }>();
  return handler ? { handler, url: url ?? null } : null;
}

/** what a `chrome` mount is about: the settings of the node whose control it is */
export function useEditorSubject<TSettings>(): TSettings | null {
  return useSettings<{ subject?: TSettings }>().subject ?? null;
}

/** …and that node's id — what a chrome asks its provider scope about (useProviderScope(id)) */
export function useEditorSubjectId(): string | null {
  return useSettings<{ subjectId?: string }>().subjectId ?? null;
}

/**
 * Where the host mounted this editor facet: `settings` — the node's settings form; `chrome` — a
 * provider's standing control in the corner of the canvas (i18n's language switch); `endpoint` — an
 * address's settings form (the facet's `Endpoint`). The host says it in the facet node's own settings.
 */
export type TEditorPlacement = 'settings' | 'chrome' | 'endpoint';

export function useEditorPlacement(): TEditorPlacement {
  return useSettings<{ placement?: TEditorPlacement }>().placement ?? 'settings';
}

/**
 * The TAB a section of a block's settings belongs to. The editor keeps the catalog — `main` (what
 * the block is: its content, its options), `styles` (how it looks), `other` (everything else) —
 * and shows one tab at a time; a name it does not know lands under `other`. Unnamed content is
 * `main`. Read by the host off the DOM, as this attribute.
 */
export type TInspectorTab = 'main' | 'styles' | 'other' | (string & {});

export const INSPECTOR_TAB_ATTRIBUTE = 'data-inspector-tab';

/**
 * WHERE an editor facet's parts go, said by wrapping them — the facet renders all of them, the
 * host shows each where it belongs:
 *
 *   return <>
 *     <BlockInspector><I18nForm /></BlockInspector>          // the selected block's settings
 *     <BlockInspector tab="other"><Advanced /></BlockInspector> // …under a tab of their own
 *     <PageInspector><LanguageSwitch /></PageInspector>      // the canvas tools, over the page
 *   </>;
 *
 * Unwrapped content is the block's settings, as it always was. The host mounts the facet in each
 * place on its own — a block's form exists while the block is selected, the page's controls for as
 * long as the canvas tools are out — and asks for the page's part only of a module that declares
 * `editorChrome`. A `tab` puts the section under that tab of the settings (no box of its own: the
 * wrapper is `display: contents`).
 */
export function BlockInspector({ tab, children }: { tab?: TInspectorTab; children?: ReactNode }): ReactNode {
  if (useEditorPlacement() !== 'settings') return null;
  return tab
    ? createElement('div', { [INSPECTOR_TAB_ATTRIBUTE]: tab, style: { display: 'contents' } }, children)
    : createElement(Fragment, null, children);
}

export function PageInspector({ children }: { children?: ReactNode }): ReactNode {
  return useEditorPlacement() === 'chrome' ? createElement(Fragment, null, children) : null;
}
