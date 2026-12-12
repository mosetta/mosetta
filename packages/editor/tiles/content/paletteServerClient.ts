// Client, data hooks, and pure domain helpers for cross-site palette servers (services).
import { useCallback, useEffect, useState } from 'react';
import { WORKBENCH_ROLES } from '@mosetta/content/workbench';
import type { TWorkbenchRole, TWorkbenchRoles } from '@mosetta/content/workbench';
import { Errors } from '@mosetta/core';
import type { IDescribedAction } from '@mosetta/server-action/core';
import { EditorRequestError } from '../../src/errors';
import { useHostDescription } from '../workbench/projectInfo';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { ApiOffersModel } from './apiClient';

/** a palette whose server runs at its publisher, as the host lists it for the editors (never its key) */
export interface ITakenPalette {
  readonly brand: string;
  readonly publisher: string;
  readonly installation: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly at: string;
  readonly by: string;
  readonly workbench?: TWorkbenchRoles;
  readonly state?: string;
  readonly byDefault?: boolean;
}

/** a palette the host gives every site from its publisher */
export interface IDefaultShown {
  readonly publisher: string;
  readonly brand: string;
  readonly connected: boolean;
  readonly declined: boolean;
}

export interface IServedListed {
  readonly services: readonly ITakenPalette[];
  readonly defaults: readonly IDefaultShown[];
  readonly mayChange: boolean;
}

/** a palette a site offers others, its server running there — what the consent shows */
export interface IPaletteOffer {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly grant: readonly string[];
  readonly workbench?: TWorkbenchRoles;
}

/** a site that added one of this site's palettes, its server running here */
export interface IInstallationShown {
  readonly id: string;
  readonly consumer: string;
  readonly brand: string;
  readonly version: string;
  readonly person: { readonly via: string; readonly login: string } | null;
  readonly status: string;
  readonly createdAt: string;
}

/** a module of the site with its actions, as the site lists them */
export interface IListedModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
}

export interface IPaletteServers {
  readonly path: string | null;
  readonly known: boolean;
  readonly listed: IServedListed | null;
  readonly failed: string | null;
  readonly modules: readonly IListedModule[] | null;
  readonly offered: readonly IPaletteOffer[];
}

export interface IAskedState<T> {
  readonly value: T | null;
  readonly failed: string | null;
}

/** Pure domain helpers for palette server URLs, grant wording, role chips, and origin parsing. */
export class PaletteServerModel {
  static readonly DOORS: Readonly<Record<string, { readonly title: string; readonly about: string }>> = {
    '@previews': { title: 'Share previews', about: 'Make links that show a draft to whoever holds them, for up to a week.' },
    '@media': { title: 'Upload media', about: 'Put pictures and files into the site\'s media.' },
    '@code': { title: 'Change the site\'s own blocks', about: 'Read, change, check and release the code of the site\'s tile palette.' },
    '@repositories': { title: 'Read linked repositories', about: 'Read the GitHub repositories linked to the site that the person can reach.' },
    '@mosetta/editor/telemetry': { title: 'Use project telemetry', about: 'Read site telemetry and save dashboards when the person has permission.' },
  };

  static readonly ROLE_WORDS: Readonly<Record<TWorkbenchRole, string>> = {
    assistant: 'The workbench\'s assistant: the chat and the assistant\'s room talk to it',
    transcribe: 'Dictation: what you say into the workbench\'s fields is written out by it',
    translate: 'Translation: missing languages in a page\'s i18n block are translated by it',
    tools: 'Tools for assistants: a program you let into the site (its connector) works with the palette\'s own tools too',
    icon: 'The site\'s icon: it draws one from the site\'s name and notes when you ask',
  };

  static readonly ROLE_CHIPS: Readonly<Record<TWorkbenchRole, string>> = {
    assistant: 'The workbench\'s assistant',
    transcribe: 'Dictation',
    translate: 'Translation',
    tools: 'Tools for assistants',
    icon: 'Draws the icon',
  };

  static hostOf(origin: string): string {
    try {
      return new URL(origin).host;
    } catch {
      // fallback: non-URL strings are displayed verbatim
      return origin;
    }
  }

  static dayOf(at: string): string {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? at : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /** what a person typed for a site: its origin — `assistant.example.com` → `https://assistant.example.com` */
  static originOfTyped(typed: string): string | null {
    const text = typed.trim();
    if (!text) return null;
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
    } catch {
      // fallback: malformed user input is treated as an invalid site origin
      return null;
    }
  }

  static rolesOf(roles: TWorkbenchRoles | undefined): TWorkbenchRole[] {
    return WORKBENCH_ROLES.filter((role) => roles?.[role]);
  }

  static permissionsLabel(n: number): string {
    return `${n} ${n === 1 ? 'permission' : 'permissions'}`;
  }

  static parseGrantWord(word: string): { readonly brand: string; readonly tile?: string } {
    let slash = word.indexOf('/');
    if (word.startsWith('@') && slash > 0) slash = word.indexOf('/', slash + 1);
    return slash > 0 ? { brand: word.slice(0, slash), tile: word.slice(slash + 1) } : { brand: word };
  }

  static toolsOf(word: string, modules: readonly IListedModule[]): { name: string; changes: boolean }[] {
    const { brand, tile } = PaletteServerModel.parseGrantWord(word);
    return modules
      .filter((m) => {
        const parts = ApiOffersModel.moduleParts(m.module);
        return parts.palette === brand && (!tile || parts.name === tile);
      })
      .flatMap((m) => m.actions.flatMap((a) => (a.tool ? [{ name: a.tool, changes: !a.readOnly }] : [])))
      .sort((a, b) => Number(a.changes) - Number(b.changes) || a.name.localeCompare(b.name));
  }

  static workbenchBase(): string {
    return WorkbenchAddress.basePathOf(null, typeof window === 'undefined' ? '/workbench' : window.location.pathname);
  }

  static paletteHref(namespace?: string): string {
    const list = WorkbenchAddress.pathOfView(PaletteServerModel.workbenchBase(), { view: 'distributions' }).pathname;
    return namespace ? `${list}?${new URLSearchParams({ palette: namespace }).toString()}` : list;
  }

  static addPaletteHref(publisher?: string, brand?: string): string {
    const query = new URLSearchParams({ ...(publisher ? { publisher } : {}), ...(brand ? { brand } : {}) }).toString();
    const page = WorkbenchAddress.pathOfView(PaletteServerModel.workbenchBase(), { view: 'distributions', adding: true }).pathname;
    return query ? `${page}?${query}` : page;
  }

  static readQuery(name: string): string | null {
    return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name);
  }

  static replaceQuery(params: Record<string, string | null>): void {
    const url = new URL(window.location.href);
    for (const [name, value] of Object.entries(params)) {
      if (value) url.searchParams.set(name, value);
      else url.searchParams.delete(name);
    }
    window.history.replaceState(window.history.state, '', url);
  }
}

/** HTTP client for querying and mutating host palette-service connections. */
export class PaletteServerClient {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  async ask<T>(input: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchImpl(input, {
      credentials: 'same-origin',
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    });
    const body = (await res.json().catch(() => null)) as (T & { error?: { code?: string; message?: string } }) | null;
    if (!res.ok || !body) {
      throw new EditorRequestError(body?.error?.message ?? body?.error?.code ?? `the site answered ${res.status}`, res.status);
    }
    return body;
  }

  disconnect(path: string, brand: string): Promise<unknown> {
    return this.ask(`${path}?brand=${encodeURIComponent(brand)}`, { method: 'DELETE' });
  }

  changeInstallation(path: string, installation: IInstallationShown): Promise<unknown> {
    return this.ask(`${path}?installation=${encodeURIComponent(installation.id)}`, {
      method: installation.status === 'active' ? 'DELETE' : 'PUT',
    });
  }

  connect(path: string, payload: { publisher: string; brand: string; version: string; grant: readonly string[] }): Promise<unknown> {
    return this.ask(path, { method: 'POST', body: JSON.stringify(payload) });
  }
}

export const paletteServerClient = new PaletteServerClient();

/** Fetches a JSON resource from the host when `path` is non-null, with an imperative `reload`. */
export function useAsked<T>(path: string | null): IAskedState<T> & { readonly reload: () => Promise<void> } {
  const [state, setState] = useState<IAskedState<T>>({ value: null, failed: null });
  const load = useCallback(async (live: () => boolean = () => true) => {
    if (!path) return;
    try {
      const value = await paletteServerClient.ask<T>(path);
      if (live()) setState({ value, failed: null });
    } catch (caught) {
      if (live()) setState({ value: null, failed: Errors.toError(caught).message });
    }
  }, [path]);
  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => {
      live = false;
    };
  }, [load]);
  return { ...state, reload: () => load() };
}

export function usePaletteServers(check = false): IPaletteServers {
  const { info, known } = useHostDescription();
  const path = info?.capabilities.services ?? null;
  const listed = useAsked<IServedListed>(path ? `${path}${check ? '?check' : ''}` : null);
  const listing = useAsked<{ modules?: IListedModule[]; services?: IPaletteOffer[] }>('/api/server-action/');
  return {
    path,
    known,
    listed: listed.value,
    failed: listed.failed,
    modules: listing.value?.modules ?? (listing.failed ? [] : null),
    offered: listing.value?.services ?? [],
  };
}
