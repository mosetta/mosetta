/**
 * @doc Cross-palette extension slots
 *
 * `<ExtensionSlot name="..." context={...} />` renders guest tiles from other connected palettes
 * that declare `extendsSlot: { target: name, order?: number }`. Guest tiles read the host's
 * typed payload via `useExtensionContext()`. Each guest renders inside its own `ErrorBoundary`,
 * `BlockScope`, and CSS scope host so a failing guest never crashes the host page.
 */
import { Component, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ErrorInfo, ReactElement, ReactNode } from 'react';
import type { IBlueprintNode } from '@mosetta/core';
import type { IResolvedExtension, TExtensionSlotMap } from '@mosetta/core/internal';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { EXTENSION_CONTEXT_TOKEN, TELEMETRY_TOKEN } from '@mosetta/runtime/client';
import type { IExtensionContextStore } from '@mosetta/runtime/client';
import { ProvideDiScope, useDi, useDiOptional, useDiScope } from '../hooks/di';
import { nodeStatesOf, ProvideNode, useNodeOptional } from '../hooks/NodeContext';
import type { INodePointer } from '../hooks/NodeContext';
import { usePage } from '../hooks/usePage';
import { useTile } from '../hooks/useTile';
import type { IComponentSide } from '../utils/definers';
import { parseReference, tileScopeClass } from '../utils/tileReference';

/** Props accepted by `<ExtensionSlot>`. */
export interface IExtensionSlotProps<TContext = unknown> {
  /** Namespaced slot identifier declared in the host tile's `definesSlots`. */
  readonly name: string;
  /** Optional context payload passed to guest tiles via `useExtensionContext()`. */
  readonly context?: TContext;
  /** Optional fallback rendered in place of an individual guest tile that throws. */
  readonly fallback?: ReactNode;
}

const EMPTY_EXTENSIONS: readonly IResolvedExtension[] = [];
const EMPTY_STORE: IExtensionContextStore = {
  snapshot: () => undefined,
  subscribe: () => () => undefined,
};

function createExtensionContextStore(initial: unknown): IExtensionContextStore & { set(next: unknown): void } {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: unknown) {
      if (Object.is(current, next)) return;
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

/** Reads the context payload passed to the enclosing `<ExtensionSlot context={...} />`. */
export function useExtensionContext<T = unknown>(): T | undefined {
  const store = useDiOptional(EXTENSION_CONTEXT_TOKEN) ?? EMPTY_STORE;
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot) as T | undefined;
}

interface IExtensionFallbackProps {
  readonly error: Error;
  readonly slotName: string;
  readonly extension: IResolvedExtension;
  readonly fallback?: ReactNode;
}

function ExtensionErrorFallback({ error, slotName, extension, fallback }: IExtensionFallbackProps): ReactElement | null {
  const telemetry = useDiOptional(TELEMETRY_TOKEN);
  useEffect(() => {
    if (!telemetry || !error) return;
    let parsed: { namespace: string; name: string; version: string } | null = null;
    try {
      parsed = parseReference(extension.reference);
    } catch {
      // fallback: malformed reference degrades to raw reference string in telemetry
      parsed = null;
    }
    telemetry.child({
      stage: 'client',
      tile: {
        brand: parsed?.namespace ?? extension.palette,
        name: parsed?.name ?? extension.reference,
        version: parsed?.version ?? '',
        side: 'component',
      },
    }).error(error, { boundary: 'ExtensionErrorBoundary', slotName, palette: extension.palette }, 'client.error');
  }, [telemetry, error, slotName, extension.palette, extension.reference]);
  return fallback !== undefined ? <>{fallback}</> : null;
}

interface IExtensionBoundaryProps {
  readonly slotName: string;
  readonly extension: IResolvedExtension;
  readonly fallback?: ReactNode;
  readonly children: ReactNode;
}

interface IExtensionBoundaryState {
  readonly error: Error | null;
}

class ExtensionErrorBoundary extends Component<IExtensionBoundaryProps, IExtensionBoundaryState> {
  constructor(props: IExtensionBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): IExtensionBoundaryState {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Telemetry reporting runs inside ExtensionErrorFallback where DI context is available.
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <ExtensionErrorFallback error={this.state.error}
                                slotName={this.props.slotName}
                                extension={this.props.extension}
                                fallback={this.props.fallback} />
      );
    }
    return this.props.children;
  }
}

function defaultSettingsOf(mod: IComponentSide<unknown>): Record<string, unknown> {
  if (typeof mod.defaultSettings !== 'function') return {};
  try {
    const raw = mod.defaultSettings();
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  } catch {
    // fallback: guest tile defaultSettings threw; provide empty settings object
    return {};
  }
}

interface IExtensionTileBodyProps {
  readonly slotName: string;
  readonly extension: IResolvedExtension;
  readonly nodeId: string;
  readonly context: unknown;
}

function ExtensionTileBody({ slotName, extension, nodeId, context }: IExtensionTileBodyProps): ReactElement | null {
  const mod = useTile<IComponentSide<unknown>>(extension.reference);
  const GuestComponent = mod.Component;
  if (typeof GuestComponent !== 'function') return null;
  if (!GuestComponent.displayName) GuestComponent.displayName = extension.reference;

  const di = useDi(DI_CONTAINER_TOKEN);
  const parentScope = useDiScope();
  const settings = useMemo(() => defaultSettingsOf(mod), [mod]);
  const syntheticNode = useMemo<IBlueprintNode>(() => ({
    id: nodeId,
    reference: extension.reference,
    children: [],
    settings,
  }), [nodeId, extension.reference, settings]);

  nodeStatesOf(di).set(nodeId, { node: syntheticNode, ssrRendered: true, children: [] });
  useEffect(() => () => {
    nodeStatesOf(di).delete(nodeId);
  }, [di, nodeId]);

  const contextStoreRef = useRef<ReturnType<typeof createExtensionContextStore> | null>(null);
  if (!contextStoreRef.current) {
    contextStoreRef.current = createExtensionContextStore(context);
  }
  const [scope] = useState(() => {
    const blockScope = new BlockScope(parentScope);
    di.registerScope(blockScope);
    di.registerValueOfToken(EXTENSION_CONTEXT_TOKEN, contextStoreRef.current!, blockScope);
    return blockScope;
  });
  // Sync context changes for subscribers after render; initial render reads the store synchronously.
  useEffect(() => {
    contextStoreRef.current?.set(context);
  }, [context]);
  useEffect(() => () => di.disposeScope(scope), [di, scope]);

  const pointer = useMemo<INodePointer>(() => ({ id: nodeId }), [nodeId]);
  return (
    <ProvideNode value={pointer}>
      <ProvideDiScope scope={scope}>
        <div className={tileScopeClass(extension.reference)}
             data-mosetta-extension-slot={slotName}
             data-mosetta-extension-palette={extension.palette}
             data-mosetta-ref={extension.reference}
             style={{ display: 'contents' }}>
          <GuestComponent />
        </div>
      </ProvideDiScope>
    </ProvideNode>
  );
}

/** Renders all resolved guest tiles attached to a named cross-palette UI extension slot. */
export function ExtensionSlot<TContext = unknown>(props: IExtensionSlotProps<TContext>): ReactElement | null {
  const { name, context, fallback } = props;
  const page = usePage();
  const hostNode = useNodeOptional();
  const map = (page as { readonly extensions?: TExtensionSlotMap } | null)?.extensions;
  const entries = map?.[name] ?? EMPTY_EXTENSIONS;
  if (!entries.length) return null;
  const hostId = hostNode?.id ?? 'root';
  return (
    <>
      {entries.map((extension) => (
        <ExtensionErrorBoundary key={extension.reference}
                                slotName={name}
                                extension={extension}
                                fallback={fallback}>
          <Suspense fallback={null}>
            <ExtensionTileBody slotName={name}
                               extension={extension}
                               nodeId={`__ext__:${hostId}:${name}:${extension.reference}`}
                               context={context} />
          </Suspense>
        </ExtensionErrorBoundary>
      ))}
    </>
  );
}
