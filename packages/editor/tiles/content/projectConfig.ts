// The project's content config as the workbench exposes it to the facets it mounts
// (EDITOR_PROJECT_CONFIG_TOKEN): a store the panels FEED from the server action they already
// run — a provider's form or chrome (i18n: which languages the project serves) only reads it.
import { useEffect } from 'react';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import { EDITOR_PROJECT_CONFIG_TOKEN } from '@mosetta/react/internal';
import type { IProjectConfigContract } from '@mosetta/react/internal';
import { useServerAction } from '@mosetta/react/server-action';
import { projectConfigToken } from './contentCommon';

class ProjectConfigStore implements IProjectConfigContract {
  private config: Readonly<Record<string, unknown>> | null = null;

  private readonly listeners = new Set<() => void>();

  readonly snapshot = () => this.config;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(config: Readonly<Record<string, unknown>>): void {
    if (JSON.stringify(config) === JSON.stringify(this.config)) return;
    this.config = config;
    for (const listener of [...this.listeners]) listener();
  }
}

function ensureProjectConfig(di: DiContainer): ProjectConfigStore {
  if (!di.hasByToken(EDITOR_PROJECT_CONFIG_TOKEN)) di.registerValueOfToken(EDITOR_PROJECT_CONFIG_TOKEN, new ProjectConfigStore());
  return di.getByToken(EDITOR_PROJECT_CONFIG_TOKEN) as ProjectConfigStore;
}

/** reads the config (one shared, cached query) and keeps the workbench's store fed with it */
export function useFeedProjectConfig(): void {
  const di = useDi(DI_CONTAINER_TOKEN);
  const store = ensureProjectConfig(di);
  const config = useServerAction({ token: projectConfigToken, input: {} });
  const data = config.isSuccess() && config.serverData.ok ? config.serverData.config : null;
  useEffect(() => {
    if (data) store.set(data);
  }, [store, data]);
}
