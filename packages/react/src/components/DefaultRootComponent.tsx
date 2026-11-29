import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { createAppContainer, PAGE_MANAGER_TOKEN, ROUTER_TOKEN } from '@mosetta/runtime/client';
import { usePageOf } from '../hooks/usePage';
import type { IRootComponentProps } from '../utils/definers';
import { BlueprintRoot } from './BlueprintNodeRenderer';

// The framework-provided page root: DI birth + children render — with
// the root body fully generic (optional slices self-wire from their hooks), an app's root module
// shrinks to a one-liner over this component. Custom chrome / extra DI registrations — write your
// own Component against the same IRootComponentProps contract.
export function DefaultRootComponent(props: IRootComponentProps): ReactElement {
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
  // the client router listens to history for as long as the root lives (inert ones listen to
  // nothing): a move swaps the tree through the very manager read above
  useEffect(() => di.getByToken(ROUTER_TOKEN).attach(), [di]);
  return (
    <>
      {/* a ROOT rendered without a tree renders nothing: it is what the palette does when it
          previews a root module as if it were a block, and a crash there says less than an empty
          box does */}
      {/* keyed by id AND module: a node of the next page under a known id but another module is
          another block — its error state and scope must not carry over */}
      {(moduleTreeNode?.children ?? []).map((child) => (
        <BlueprintRoot key={`${child.id}@${child.reference}`}
                       di={di}
                       moduleTreeNode={child} />
      ))}
    </>
  );
}
