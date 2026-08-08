import { Component, ErrorInfo, useMemo } from 'react';
import { IWithChildren } from '../commonModels';
import { INodePointer, IWithError, nodeStatesOf, ProvideNode } from '@distrojs/react/context';
import { usePage } from '@distrojs/react/context';
import { IFallbackModule } from '../definers';
import { useDi } from '@distrojs/react/di';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import type { IWithModuleTreeNode } from '@distrojs/core';

type TBoundaryProps = IWithChildren & IWithModuleTreeNode & { ssrRendered: boolean };

function FallbackRenderer({ error, moduleTreeNode, ssrRendered }: IWithError & Omit<TBoundaryProps, 'children'>) {
  const page = usePage();
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const di = useDi(DI_CONTAINER_TOKEN);

  // the fallback stands in for the node, so it owns the node's STATE (the body that would have
  // written it is the thing that just died) and a pointer with the error aboard — useError() is
  // a derivation over the same pair as every other hook
  nodeStatesOf(di).set(moduleTreeNode.id, { node: moduleTreeNode, ssrRendered, children: [] });
  const pointer = useMemo<INodePointer>(() => ({
    id: moduleTreeNode.id,
    error,
  }), [moduleTreeNode.id, error]);

  // Read the fallback via the holder directly (NOT useModule, which throws) so a fallback that is
  // itself missing/failed cannot crash the app — we degrade to a minimal inline message instead.
  const fallbackRef = page && page.fallback;
  const fb = fallbackRef ? holder.getModule(fallbackRef) : undefined;
  const fallbackModule = fb && !fb.error ? (fb.module as IFallbackModule<unknown> | undefined) : undefined;

  if (!fallbackModule || !fallbackModule.Component) {
    return <div data-distrojs-error="">{String((error && error.message) || error)}</div>;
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

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    // TODO: log error here
  }

  render() {
    if (this.state.error) {
      return <FallbackRenderer error={this.state.error}
                               moduleTreeNode={this.props.moduleTreeNode}
                               ssrRendered={this.props.ssrRendered} />;
    }

    return <>{this.props.children}</>;
  }
}
