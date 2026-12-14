/**
 * @doc Embedding a mosaic in any React app
 *
 * Mount Mosetta tiles inside any existing React application (Next.js, Vite, SPA) without handing
 * over the document root or routing. Wrap the app (or a subtree) in
 * `<MosaicProvider tileHosts={[...]}>` and render one or more `<Mosaic blueprint={...} />` trees
 * inside it.
 *
 * Each entry in `tileHosts` is either a base URL string or an `ITileHostConfig`
 * (`{ url: string; key?: string }`). The provider builds a single shared `MosaicTilesHolder` that
 * fetches tile catalogs, resolves versioned dependencies, and shares loaded modules across all
 * `<Mosaic>` instances under it.
 *
 * Host-app React deduplication runs through `substitutions`: pass `{ react, 'react/jsx-runtime' }`
 * (or additional shared modules) so dynamically loaded tiles use the host application's React
 * instance instead of loading a second copy.
 *
 * Each `<Mosaic>` creates an isolated DI scope with an `InertRouter` (unless a custom `router` is
 * provided) and a style-only `MosaicStyleHeadWriter`: `useStyler()` stylesheets are injected into
 * `document.head` and removed on unmount, while host `<title>` and `<meta>` tags stay untouched.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Errors } from '@mosetta/core';
import type { IBlueprint, IBlueprintNode } from '@mosetta/core';
import { DiContainer } from '@mosetta/di';
import type { IMosaicEnvelope } from '@mosetta/runtime/bootstrap';
import {
  DefaultPageManager, HEAD_KEY_ATTRIBUTE, HEAD_WRITER_TOKEN, InertRouter, MemoryRefViews,
  PAGE_MANAGER_TOKEN, PARENT_DI_TOKEN, PREVIEW_TYPE_TOKEN, REF_VIEWS_TOKEN, ROUTER_TOKEN,
  SSR_RENDER_CHANNEL_TOKEN, TELEMETRY_TOKEN, TILES_HOLDER_TOKEN,
} from '@mosetta/runtime/client';
import type { IHeadWriter, IRouter, ITilesHolder as IClientTilesHolder } from '@mosetta/runtime/client';
import { NOOP_TELEMETRY } from '@mosetta/telemetry-core';
import { BlueprintRoot } from './components/BlueprintNodeRenderer';
import { ReactBindingError } from './errors';
import { usePageOf } from './hooks/usePage';
import { MosaicTilesHolder } from './mosaicHolder';
import type { IMosaicTilesHolder, IMosaicVersionsConfig, ITileHostConfig, TTileHostInput } from './mosaicHolder';

export type { ITileHostConfig, TTileHostInput, IMosaicVersionsConfig, IMosaicTilesHolder };

export interface IMosaicProviderProps {
  readonly tileHosts: readonly TTileHostInput[];
  readonly versions?: IMosaicVersionsConfig;
  readonly substitutions?: Readonly<Record<string, unknown>>;
  readonly fetch?: typeof fetch;
  readonly fallback?: ReactNode;
  readonly children?: ReactNode;
}

export interface IMosaicProps {
  readonly blueprint: IBlueprint | IBlueprintNode;
  readonly router?: IRouter;
  readonly fallback?: ReactNode;
  readonly onError?: (error: Error) => void;
}

export interface IMosaicContextValue {
  readonly holder: IMosaicTilesHolder;
  readonly fallback?: ReactNode;
}

interface IMosaicScope {
  readonly di: DiContainer;
  readonly manager: DefaultPageManager;
  readonly headWriter: MosaicStyleHeadWriter;
  readonly router: IRouter;
}

const MosaicContext = createContext<IMosaicContextValue | null>(null);

/** Style-only DOM head writer: supports `useStyler()` without touching host `<title>`/`<meta>`, cleans up on unmount. */
class MosaicStyleHeadWriter implements IHeadWriter {
  private readonly elements = new Map<string, HTMLStyleElement>();

  addToHead(...args: [key: string, tag: string, attributes: Record<string, string>, html?: string]): void {
    const [key, tag, attributes, html] = args;
    if (tag.toLowerCase() !== 'style' || typeof document === 'undefined' || !document.head) return;
    const next = document.createElement('style');
    next.setAttribute(HEAD_KEY_ATTRIBUTE, key);
    for (const [name, value] of Object.entries(attributes)) next.setAttribute(name, value);
    next.textContent = html ?? '';
    const existing = this.elements.get(key);
    if (existing && existing.parentNode) existing.replaceWith(next);
    else document.head.appendChild(next);
    this.elements.set(key, next);
  }

  removeFromHead(key: string): void {
    const existing = this.elements.get(key);
    if (!existing) return;
    existing.remove();
    this.elements.delete(key);
  }

  headKeys(): string[] {
    return [...this.elements.keys()];
  }

  attach(): () => void {
    if (typeof document !== 'undefined' && document.head) {
      for (const element of this.elements.values()) {
        if (!element.parentNode) document.head.appendChild(element);
      }
    }
    return () => {
      for (const element of this.elements.values()) element.remove();
    };
  }
}

function normalizeBlueprint(input: IBlueprint | IBlueprintNode): IBlueprint {
  if ('pattern' in input && typeof input.pattern === 'string') return { ...input, ssrRendered: true } as IBlueprint;
  return { id: '__mosaic__', reference: '', pattern: '/', children: [input], ssrRendered: true } as IBlueprint;
}

function toPrepareEnvelope(page: IBlueprint): IMosaicEnvelope {
  const envelope = page as IBlueprint & Partial<IMosaicEnvelope>;
  return {
    reference: '',
    children: page.children,
    fallback: page.fallback,
    catalog: envelope.catalog,
    providers: envelope.providers,
  };
}

function tileHostsKey(tileHosts: readonly TTileHostInput[]): string {
  return JSON.stringify(tileHosts.map((entry) => (typeof entry === 'string' ? entry : [entry.key ?? '', entry.url])));
}

function createMosaicScope(holder: IMosaicTilesHolder, initialPage: IBlueprint, customRouter?: IRouter): IMosaicScope {
  const di = new DiContainer();
  const manager = new DefaultPageManager(initialPage);
  const headWriter = new MosaicStyleHeadWriter();
  const router = customRouter ?? new InertRouter();
  di.registerValueOfToken(TILES_HOLDER_TOKEN, holder as unknown as IClientTilesHolder);
  di.registerValueOfToken(PAGE_MANAGER_TOKEN, manager);
  di.registerValueOfToken(HEAD_WRITER_TOKEN, headWriter);
  di.registerValueOfToken(SSR_RENDER_CHANNEL_TOKEN, null);
  di.registerValueOfToken(PARENT_DI_TOKEN, null);
  di.registerValueOfToken(REF_VIEWS_TOKEN, new MemoryRefViews());
  di.registerValueOfToken(PREVIEW_TYPE_TOKEN, null);
  di.registerValueOfToken(ROUTER_TOKEN, router);
  di.registerValueOfToken(TELEMETRY_TOKEN, NOOP_TELEMETRY);
  return { di, manager, headWriter, router };
}

export function useMosaic(): IMosaicContextValue {
  const value = useContext(MosaicContext);
  if (!value) {
    throw new ReactBindingError({
      appErrorType: 'REACT_CONTEXT_MISSING',
      message: 'useMosaic() must be used inside <MosaicProvider>.',
    });
  }
  return value;
}

export function MosaicProvider(props: IMosaicProviderProps): ReactElement {
  const hostsKey = tileHostsKey(props.tileHosts);
  const versionsKey = JSON.stringify(props.versions ?? null);
  const tileHostsRef = useRef(props.tileHosts);
  tileHostsRef.current = props.tileHosts;
  const versionsRef = useRef(props.versions);
  versionsRef.current = props.versions;

  const holder = useMemo<IMosaicTilesHolder>(
    () => new MosaicTilesHolder({
      tileHosts: tileHostsRef.current,
      versions: versionsRef.current,
      substitutions: props.substitutions,
      fetch: props.fetch,
    }),
    [hostsKey, versionsKey, props.substitutions, props.fetch],
  );

  useEffect(() => {
    void holder.ensureCatalog();
  }, [holder]);

  const value = useMemo<IMosaicContextValue>(() => ({ holder, fallback: props.fallback }), [holder, props.fallback]);
  return <MosaicContext.Provider value={value}>{props.children}</MosaicContext.Provider>;
}

export function Mosaic(props: IMosaicProps): ReactElement | null {
  const { holder, fallback: providerFallback } = useMosaic();
  const normalizedPage = useMemo(() => normalizeBlueprint(props.blueprint), [props.blueprint]);
  const prepareTarget = useMemo(() => toPrepareEnvelope(normalizedPage), [normalizedPage]);
  const initialPageRef = useRef(normalizedPage);
  initialPageRef.current = normalizedPage;

  const scope = useMemo(() => createMosaicScope(holder, initialPageRef.current, props.router), [holder, props.router]);
  const [preparedFor, setPreparedFor] = useState<object | null>(() => (holder.isPrepared(prepareTarget) ? props.blueprint : null));
  const onErrorRef = useRef(props.onError);
  onErrorRef.current = props.onError;

  useEffect(() => scope.headWriter.attach(), [scope]);
  useEffect(() => scope.router.attach(), [scope]);

  useEffect(() => {
    if (holder.isPrepared(prepareTarget)) {
      scope.manager.setCurrentPage(normalizedPage);
      setPreparedFor(props.blueprint);
      return;
    }
    let cancelled = false;
    holder.prepare(prepareTarget).then(
      () => {
        if (cancelled) return;
        scope.manager.setCurrentPage(normalizedPage);
        setPreparedFor(props.blueprint);
      },
      (caught: unknown) => {
        if (!cancelled) onErrorRef.current?.(Errors.toError(caught));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [holder, scope.manager, normalizedPage, prepareTarget, props.blueprint]);

  const page = usePageOf(scope.manager);
  const isReady = preparedFor === props.blueprint || holder.isPrepared(prepareTarget);
  if (!isReady) {
    const fallback = props.fallback !== undefined ? props.fallback : (providerFallback ?? null);
    return fallback == null ? null : <>{fallback}</>;
  }

  return (
    <>
      {(page?.children ?? []).map((child) => (
        <BlueprintRoot key={`${child.id}@${child.reference}`}
                       di={scope.di}
                       moduleTreeNode={child} />
      ))}
    </>
  );
}
