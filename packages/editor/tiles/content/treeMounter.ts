// The MOUNTER's DI face: the mechanism (mountedTree.ts) hung into the container, so that any
// code with a DiContainer — a panel in any binding, a service, a test — can host someone else's
// application. `useMountedTree` is merely the react adapter over this.
//
// Registered as a CLASS, not a prebuilt value: its one dependency is the modules holder, which
// every application container carries — so construction is the container's job. (EditingAutosave
// next door is built by hand for a reason this service does not have: it needs the caller's module
// reference and a manual server-data handle, which a container cannot know by itself.)
import { DI_CONTAINER_TOKEN, DiContainer, DiInject, DiService, SingleDiToken } from '@mosetta/di';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { MountedTree } from './mountedTree';

export const TREE_MOUNTER_TOKEN = new SingleDiToken<TreeMounter>('@mosetta/editor/tree-mounter');

@DiService(TREE_MOUNTER_TOKEN)
export class TreeMounter {
  constructor(
    @DiInject(TILES_HOLDER_TOKEN) private readonly holder: typeof TILES_HOLDER_TOKEN.tokenType,
    // the mounter's own container IS the host application's — every mounted application gets it
    // as its parent (IMountOptions.parentDi, the Unity door)
    @DiInject(DI_CONTAINER_TOKEN) private readonly di: DiContainer,
  ) {}

  create(): MountedTree {
    return new MountedTree(this.holder, this.di);
  }
}

/** brought into being on first use, like the session — it belongs to the workbench, not a panel */
export function ensureTreeMounter(di: DiContainer): TreeMounter {
  if (!di.hasByToken(TREE_MOUNTER_TOKEN)) di.registerServices(TreeMounter);
  return di.getByToken(TREE_MOUNTER_TOKEN);
}
