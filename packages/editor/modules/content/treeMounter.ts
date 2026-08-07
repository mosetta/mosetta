// The MOUNTER's DI face: the mechanism (mountedTree.ts) hung into the container, so that any
// code with a DiContainer — a panel in any binding, a service, a test — can host someone else's
// application. `useMountedTree` is merely the react adapter over this.
//
// Registered as a CLASS, not a prebuilt value: its one dependency is the modules holder, which
// every application container carries — so construction is the container's job. (EditingAutosave
// next door is built by hand for a reason this service does not have: it needs the caller's module
// reference and a manual server-data handle, which a container cannot know by itself.)
import { DiContainer, DiInject, DiService, SingleDiToken } from '@distrojs/di';
import { MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { MountedTree } from './mountedTree';

export const TREE_MOUNTER_TOKEN = new SingleDiToken<TreeMounter>('TREE_MOUNTER_TOKEN');

@DiService(TREE_MOUNTER_TOKEN)
export class TreeMounter {
  constructor(
    @DiInject(MODULES_HOLDER_TOKEN) private readonly holder: typeof MODULES_HOLDER_TOKEN.tokenType,
  ) {}

  create(): MountedTree {
    return new MountedTree(this.holder);
  }
}

/** brought into being on first use, like the session — it belongs to the workbench, not a panel */
export function ensureTreeMounter(di: DiContainer): TreeMounter {
  if (!di.hasByToken(TREE_MOUNTER_TOKEN)) di.registerServices(TreeMounter);
  return di.getByToken(TREE_MOUNTER_TOKEN);
}
