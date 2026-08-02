import { useState } from 'react';
import { createAppContainer } from '@distrojs/runtime/client';
import type { IRootComponentProps } from '../definers';
import { ModuleTreeRoot } from './ModuleTreeNodeRenderer';

// The framework-provided page root: DI birth + children render — with
// the root body fully generic (optional slices self-wire from their hooks), an app's root module
// shrinks to a one-liner over this component. Custom chrome / extra DI registrations — write your
// own Component against the same IRootComponentProps contract.
export function DefaultRootComponent(props: IRootComponentProps) {
  const { moduleTreeNode } = props;
  // fresh container per mount — on the server that is per request/render of a cached isolate;
  // the WHOLE props object goes in so the server's ssrChannel rides along
  const [di] = useState(() => createAppContainer(props));
  return (
    <>
      {(moduleTreeNode.children ?? []).map((child) => (
        <ModuleTreeRoot key={child.id}
                        di={di}
                        moduleTreeNode={child} />
      ))}
    </>
  );
}
