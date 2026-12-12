// The theme variables around the selected node as the workbench exposes them to the forms it
// mounts (EDITOR_THEME_VARIABLES_TOKEN): a store the settings host FEEDS from the document, the
// project's prefabs and the author's views — a block's styler only reads it.
import { useEffect, useMemo } from 'react';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import { EDITOR_THEME_VARIABLES_TOKEN } from '@mosetta/react/internal';
import type { IThemeVariablesContract } from '@mosetta/react/internal';
import type { IStyleVariable } from '@mosetta/core';
import type { IEditingState } from '@mosetta/content';
import { useProjectPrefabs } from './projectPrefabs';
import { themesAround, themeVariablesAround } from './themeScope';

class ThemeVariablesStore implements IThemeVariablesContract {
  private variables: readonly IStyleVariable[] = [];

  private readonly listeners = new Set<() => void>();

  readonly snapshot = () => this.variables;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(variables: readonly IStyleVariable[]): void {
    if (JSON.stringify(variables) === JSON.stringify(this.variables)) return;
    this.variables = variables;
    for (const listener of [...this.listeners]) listener();
  }
}

function ensureThemeVariables(di: DiContainer): ThemeVariablesStore {
  if (!di.hasByToken(EDITOR_THEME_VARIABLES_TOKEN)) di.registerValueOfToken(EDITOR_THEME_VARIABLES_TOKEN, new ThemeVariablesStore());
  return di.getByToken(EDITOR_THEME_VARIABLES_TOKEN) as ThemeVariablesStore;
}

/** keeps the workbench's store fed with the variables around the node the settings are about */
export function useFeedThemeVariables(state: IEditingState): void {
  const store = ensureThemeVariables(useDi(DI_CONTAINER_TOKEN));
  const project = useProjectPrefabs();
  const variables = useMemo(() => (state.doc && state.selectedNodeId
    ? themeVariablesAround(themesAround(state.doc, state.selectedNodeId, (reference) => project.treeOf(reference)?.doc ?? null), state.views)
    : []), [state.doc, state.selectedNodeId, state.views, project]);
  useEffect(() => store.set(variables), [store, variables]);
}
