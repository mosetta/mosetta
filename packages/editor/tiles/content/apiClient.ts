// Client and pure domain model for the workbench API addresses view.
import { useCallback, useEffect, useState } from 'react';
import { ENTITY_NAME_RE } from '@mosetta/content';
import type { ICatalogEntry, IContentMutationTarget, IPageDoc } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import { useComponent } from '@mosetta/react';
import { useRouter } from '@mosetta/react/internal';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';
import type { IDescribedAction, IDescribedHandler } from '@mosetta/server-action/core';
import { EditorRequestError } from '../../src/errors';
import { useSelectedScope } from '../workbench/selectedScope';
import { NEW_ITEM, WorkbenchAddress } from '../workbench/workbenchAddress';
import { listComponentsToken, listPagesToken } from './contentCommon';
import type { IPageListEntry } from './contentCommon';

/** the address parameters: the address opened, and what a palette asked to install */
export const INSTALL_PARAM = 'install';
export const INSTALL_AS_PARAM = 'as';

export type TAddressSettings = Record<string, unknown>;

/** a module of the site with what it offers, as the site lists it */
export interface IOfferingModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
  readonly handlers: readonly IDescribedHandler[];
}

/**
 * What may answer at an address: a HANDLER a module offers, or one of its ACTIONS.
 */
export interface IOffered {
  readonly kind: 'handler' | 'action';
  readonly module: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly route?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly offered: boolean;
}

export interface IAddressListed {
  readonly name: string;
  readonly target: IContentMutationTarget;
  readonly route: string | null;
  readonly live: number | null;
}

/** what a form of an address needs of the catalog: the editor sides there are, the blocks for its root */
export interface ICatalogCtx {
  readonly components: readonly ICatalogEntry[];
  readonly editors: ReadonlySet<string>;
}

/** Pure domain helpers for parsing server module offers, validating routes, and building workbench URLs. */
export class ApiOffersModel {
  static moduleParts(module: string): { palette: string; name: string; version: string } {
    const parsed = parseBlueprintRef(module);
    return parsed
      ? { palette: parsed.pkg, name: parsed.tile, version: parsed.version }
      : { palette: '?', name: module, version: '' };
  }

  static offeredOf(modules: readonly IOfferingModule[]): IOffered[] {
    const handlers = modules.flatMap((m) => m.handlers.map((h): IOffered => ({
      kind: 'handler',
      module: m.module,
      name: h.name,
      title: h.title ?? `${ApiOffersModel.moduleParts(m.module).name}.${h.name}`,
      description: h.description,
      ...(h.route ? { route: h.route } : {}),
      ...(h.settings ? { settings: h.settings } : {}),
      offered: true,
    })));
    const actions = modules
      .flatMap((m) => m.actions.map((a): IOffered => ({
        kind: 'action',
        module: m.module,
        name: a.name,
        title: `${ApiOffersModel.moduleParts(m.module).name}.${a.name}`,
        description: a.description,
        ...(a.address?.route ? { route: a.address.route } : {}),
        input: a.input,
        offered: a.address !== undefined,
      })))
      .sort((a, b) => Number(b.offered) - Number(a.offered));
    return [...handlers, ...actions];
  }

  static keyOf(offered: { kind: string; module: string; name: string }): string {
    return `${offered.kind}:${offered.module}/${offered.name}`;
  }

  static addressNameOf(route: string, taken: ReadonlySet<string>): string {
    const words = route.split(/[^A-Za-z0-9]+/).filter(Boolean);
    let name = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join('') || 'address';
    if (!/^[a-z]/.test(name)) name = `api${name}`;
    name = name.slice(0, 40);
    if (!ENTITY_NAME_RE.test(name)) name = 'address';
    let candidate = name;
    for (let n = 2; taken.has(candidate); n++) candidate = `${name}${n}`;
    return candidate;
  }

  static routeProblem(route: string): string | null {
    if (!route.startsWith('/')) return 'A route starts with /';
    if (/\s/.test(route)) return 'A route has no spaces';
    const lower = route.toLowerCase();
    if (lower === '/__mosetta__' || lower.startsWith('/__mosetta__/') || lower.startsWith('/api/server-action')) {
      return 'This route belongs to the site\'s host';
    }
    return null;
  }

  static listedOf(entries: readonly IPageListEntry[]): IAddressListed[] {
    return entries
      .filter((e) => e.meta.endpoint)
      .map((e) => ({ name: e.name, target: e.target, route: e.livePattern ?? e.drafts[0]?.pattern ?? null, live: e.meta.live }))
      .sort((a, b) => (a.route ?? '').localeCompare(b.route ?? ''));
  }

  static offeredFor(doc: IPageDoc, offers: readonly IOffered[]): IOffered | null {
    const at = ApiOffersModel.moduleParts(doc.reference);
    const spec = doc.endpoint;
    const name = spec?.kind === 'action' ? spec.action : spec?.handler;
    return offers.find((o) => {
      const parts = ApiOffersModel.moduleParts(o.module);
      return o.kind === spec?.kind && parts.palette === at.palette && parts.name === at.name && o.name === name;
    }) ?? null;
  }

  static workbenchBase(): string {
    return WorkbenchAddress.basePathOf(null, typeof window === 'undefined' ? '/workbench' : window.location.pathname);
  }

  static apiHref(address?: string): string {
    const path = WorkbenchAddress.pathOfView(ApiOffersModel.workbenchBase(), address ? { view: 'api', address } : { view: 'api' }).pathname;
    const scope = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search).get('scope') ?? 'common';
    return WorkbenchAddress.scopeHref(path, scope);
  }

  static installHref(module: string, name: string, as: 'handler' | 'action'): string {
    const params = new URLSearchParams({ [INSTALL_PARAM]: `${module}/${name}`, [INSTALL_AS_PARAM]: as });
    return `${ApiOffersModel.apiHref(NEW_ITEM)}?${params.toString()}`;
  }

  static readParam(name: string): string | null {
    return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name);
  }
}

/** HTTP client for querying site server-action offers and invoking editor content actions. */
export class ApiContentClient {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  async listOffers(): Promise<readonly IOfferingModule[]> {
    const res = await this.fetchImpl('/api/server-action/', { headers: { accept: 'application/json' }, credentials: 'same-origin' });
    const traceId = res.headers.get('x-mosetta-trace-id')?.trim() || undefined;
    if (!res.ok) throw new EditorRequestError(`the site answered ${res.status}`, res.status, { traceId });
    const body = await res.json() as { modules?: IOfferingModule[] };
    return body.modules ?? [];
  }

  private parseActionError(
    status: number,
    headerTrace: string | undefined,
    body: { ok?: boolean; message?: string; issues?: string[]; traceId?: string; error?: { code?: string; message?: string; traceId?: string } } | null,
  ): EditorRequestError {
    const traceId = body?.error?.traceId ?? body?.traceId ?? headerTrace;
    if (!body) return new EditorRequestError(`the site answered ${status}`, status, { traceId });
    if (body.ok === false) {
      const msg = body.issues?.length ? body.issues.join('; ') : (body.message ?? 'refused');
      return new EditorRequestError(msg, 400, { traceId });
    }
    const msg = body.error?.message ?? body.error?.code ?? `the site answered ${status}`;
    return new EditorRequestError(msg, status, { traceId });
  }

  async callAction<T>(module: string, action: string, input: unknown): Promise<{ ok: true } & T> {
    const res = await this.fetchImpl(serverActionRoute(module, action), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      credentials: 'same-origin',
    });
    const body = await res.json().catch(() => null) as (
      { ok?: boolean; message?: string; issues?: string[]; traceId?: string; error?: { code?: string; message?: string; traceId?: string } } & T
    ) | null;
    const headerTrace = res.headers.get('x-mosetta-trace-id')?.trim() || undefined;
    if (!res.ok || !body || body.ok === false) {
      throw this.parseActionError(res.status, headerTrace, body);
    }
    return body as { ok: true } & T;
  }
}

const defaultApiClient = new ApiContentClient();

export type TContentCall = <T>(action: string, input: unknown) => Promise<{ ok: true } & T>;

export function useSiteOffers(): { modules: readonly IOfferingModule[] | null; failed: string | null } {
  const [modules, setModules] = useState<readonly IOfferingModule[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    defaultApiClient.listOffers()
      .then((list) => {
        if (live) setModules(list);
      })
      .catch((caught: unknown) => {
        if (live) setFailed(Errors.toError(caught).message);
      });
    return () => {
      live = false;
    };
  }, []);
  return { modules, failed };
}

export function useContentCall(): TContentCall {
  const { reference } = useComponent();
  const module = fullServerTileId({ namespace: reference.namespace, version: reference.version, name: 'content' });
  return useCallback(<T>(action: string, input: unknown) => defaultApiClient.callAction<T>(module, action, input), [module]);
}

export function useCatalogCtx(): ICatalogCtx | null {
  const call = useContentCall();
  const [ctx, setCtx] = useState<ICatalogCtx | null>(null);
  useEffect(() => {
    let live = true;
    call<{ components: ICatalogEntry[] }>(listComponentsToken.actionName, { types: ['component', 'editor'] })
      .then(({ components }) => live && setCtx({ components, editors: new Set(components.filter((c) => c.reference.type === 'editor').map((c) => c.id)) }))
      .catch(() => live && setCtx({ components: [], editors: new Set() }));
    return () => {
      live = false;
    };
  }, []);
  return ctx;
}

export function useAddressEntries(round: number): { entries: readonly IPageListEntry[] | null; failed: string | null } {
  const call = useContentCall();
  const scopeId = useSelectedScope();
  const [entries, setEntries] = useState<readonly IPageListEntry[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    call<{ pages: IPageListEntry[] }>(listPagesToken.actionName, { kind: 'pages', scopeId })
      .then(({ pages }) => live && setEntries(pages))
      .catch((caught: unknown) => live && setFailed(Errors.toError(caught).message));
    return () => {
      live = false;
    };
  }, [round, scopeId]);
  return { entries, failed };
}

/** Navigates within the workbench via the client router, falling back to full page navigation. */
export function useWorkbenchNavigate(): (href: string, replace?: boolean) => void {
  const router = useRouter();
  return useCallback((href: string, replace = false) => {
    void (replace ? router.replace(href) : router.navigate(href)).then((moved) => {
      if (!moved) window.location.assign(href);
    });
  }, [router]);
}
