import { useEffect, useMemo, useState } from 'react';
import { createAppContainer, PAGE_MANAGER_TOKEN } from '@distrojs/runtime/client';
import { usePageOf } from '@distrojs/react/context';
import type { IRootComponentProps } from '../definers';
import { ModuleTreeRoot } from './ModuleTreeNodeRenderer';

// The framework-provided page root: DI birth + children render — with
// the root body fully generic (optional slices self-wire from their hooks), an app's root module
// shrinks to a one-liner over this component. Custom chrome / extra DI registrations — write your
// own Component against the same IRootComponentProps contract.
export function DefaultRootComponent(props: IRootComponentProps) {
  // fresh container per mount — on the server that is per request/render of a cached isolate;
  // the WHOLE props object goes in so the server's ssrChannel rides along
  const [di] = useState(() => createAppContainer(props));
  // the tree comes from the page MANAGER, not from the prop it was born with: the manager is where
  // a live composition tool puts a new tree (see PageManager), and the first snapshot is that very
  // prop — so the mirror pass renders exactly what the server sent
  const manager = useMemo(() => di.getByToken(PAGE_MANAGER_TOKEN), [di]);
  // A HOST that mounted this app hands over new trees through the prop (IMountHandle.render), a
  // live composition tool puts them straight into the manager — and the manager is what everything
  // below reads either way. Keyed on the prop, so a tree that arrived the other way is not undone.
  useEffect(() => {
    manager.setCurrentPage(props.moduleTreeNode as Parameters<typeof manager.setCurrentPage>[0]);
  }, [manager, props.moduleTreeNode]);
  const moduleTreeNode = usePageOf(manager);
  return (
    <>
      {/* a ROOT rendered without a tree renders nothing: it is what the palette does when it
          previews a root module as if it were a block, and a crash there says less than an empty
          box does */}
      {(moduleTreeNode?.children ?? []).map((child) => (
        <ModuleTreeRoot key={child.id}
                        di={di}
                        moduleTreeNode={child} />
      ))}
    </>
  );
}
