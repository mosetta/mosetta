import { Component, ErrorInfo, PropsWithChildren, ReactNode, useEffect, useMemo } from 'react';

import { INodePointer, IWithError, nodeStatesOf, ProvideNode } from '../hooks/NodeContext';
import { usePage } from '../hooks/usePage';
import { IFallbackSide } from '../utils/definers';
import { useDi, useDiOptional } from '../hooks/di';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { TELEMETRY_TOKEN, TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { parseReference } from '../utils/tileReference';
import type { IWithBlueprintNode } from '@mosetta/core/internal';

type TBoundaryProps = PropsWithChildren & IWithBlueprintNode & { ssrRendered: boolean };

function FallbackRenderer({ error, moduleTreeNode, ssrRendered }: IWithError & Omit<TBoundaryProps, 'children'>) {
  const page = usePage();
  const holder = useDi(TILES_HOLDER_TOKEN);
  const di = useDi(DI_CONTAINER_TOKEN);
  const telemetry = useDiOptional(TELEMETRY_TOKEN);

  useEffect(() => {
    if (!telemetry || !error) return;
    const ref = moduleTreeNode.reference ?? '';
    let parsed: { namespace: string; name: string; version: string } | null = null;
    if (ref) {
      try {
        parsed = parseReference(ref);
      } catch {
        // fallback: an unparseable tile reference degrades to empty parsed metadata for telemetry
        parsed = null;
      }
    }
    telemetry.child({
      stage: 'client',
      tile: {
        brand: parsed?.namespace ?? '',
        name: parsed?.name ?? ref,
        version: parsed?.version ?? '',
        side: 'component',
        nodeId: moduleTreeNode.id,
      },
    }).error(error, { ssrRendered, boundary: 'ComponentErrorHandler' }, 'client.error');
  }, [telemetry, error, moduleTreeNode.id, moduleTreeNode.reference, ssrRendered]);

  // the fallback stands in for the node, so it owns the node's STATE (the body that would have
  // written it is the thing that just died) and a pointer with the error aboard — useError() is
  // a derivation over the same pair as every other hook
  nodeStatesOf(di).set(moduleTreeNode.id, { node: moduleTreeNode, ssrRendered, children: [] });
  const pointer = useMemo<INodePointer>(() => ({
    id: moduleTreeNode.id,
    error,
  }), [moduleTreeNode.id, error]);

  // Read the fallback via the holder directly (NOT useTile, which throws) so a fallback that is
  // itself missing/failed cannot crash the app — we degrade to a minimal inline message instead.
  const fallbackRef = page && page.fallback;
  const fb = fallbackRef ? holder.getModule(fallbackRef) : undefined;
  const fallbackModule = fb && !fb.error ? (fb.module as IFallbackSide<unknown> | undefined) : undefined;

  if (!fallbackModule || !fallbackModule.Component) {
    return <div data-mosetta-error="">{String((error && error.message) || error)}</div>;
  }

  const Fallback = fallbackModule.Component;

  return (
    <ProvideNode value={pointer}>
      <Fallback />
    </ProvideNode>
  );
}

export class ComponentErrorHandler extends Component<TBoundaryProps, IWithError> {
  constructor(props: TBoundaryProps) {
    super(props);

    this.state = {
      error: undefined!,
    };
  }

  static getDerivedStateFromError(error: Error): IWithError {
    return { error };
  }

  componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Telemetry error reporting runs in FallbackRenderer where DI context is available.
  }

  render(): ReactNode {
    if (this.state.error) {
      return <FallbackRenderer error={this.state.error}
                               moduleTreeNode={this.props.moduleTreeNode}
                               ssrRendered={this.props.ssrRendered} />;
    }

    return <>{this.props.children}</>;
  }
}
