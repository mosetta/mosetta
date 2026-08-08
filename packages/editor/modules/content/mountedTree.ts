// The MOUNTER's mechanism: instancing someone else's application into an element — plain logic,
// because nothing about it is react (code-conventions §7a). The DI face lives next door in
// treeMounter.ts, the react adapter is useMountedTree; this file depends on neither, so any
// binding — or a unit test — can drive it directly.
//
// What a MountedTree keeps is ONE application: a new spec with the same root hands the running
// application a new tree (IMountHandle.render), and only a different ROOT — a provider on another
// binding — or a different element is worth building a new application for.
import { Errors } from '@distrojs/core';
import type { IModulesHolder, IMountPreview } from '@distrojs/runtime/client';
import type { IMountHandle, IRootComponentModule } from '@distrojs/react';
import type { IModuleTreeNode } from '@distrojs/core';

/** what a HOST shows in place of anything it mounted that failed to render */
export const HOST_FALLBACK = '_ns_distrojs-editor_t_component_n_hostFallback_v_0_0_1';

export interface IMountSpec {
  /** the root module that will mount this tree — its binding is what actually renders */
  readonly rootReference: string;
  readonly tree: IModuleTreeNode;
  /**
   * Contracts for what is being mounted, by string name. Read ONCE, at mount: a contract is a
   * store the host keeps for the panel's lifetime, not a value that arrives with each tree.
   */
  readonly host?: Readonly<Record<string, unknown>>;
  /** the specimen declaration for the mounted application's container (IMountOptions.preview) */
  readonly preview?: IMountPreview;
}

/** the synthetic page a host mounts: its root, its fallback, and the subject inside */
export function hostedPage(rootReference: string, children: readonly IModuleTreeNode[]): IModuleTreeNode {
  return {
    id: '__hosted',
    reference: rootReference,
    children: children as IModuleTreeNode[],
    ...{ pattern: '/', fallback: HOST_FALLBACK },
  };
}

export async function loadModule(holder: IModulesHolder, reference: string) {
  const loaded = holder.loadModule ? await holder.loadModule(reference) : holder.getModule(reference);
  return loaded?.error ? undefined : loaded;
}

/**
 * One application, kept alive across specs. The element comes as a PROVIDER, not a node: loading
 * the root takes time, and the element that asked may be gone — or replaced — by the time the
 * modules arrive; the mount goes into whatever the provider answers then.
 */
export class MountedTree {
  private app: {
    root: string;
    element: HTMLElement;
    host?: IMountSpec['host'];
    preview?: IMountPreview;
    handle: IMountHandle;
  } | null = null;

  /** every show takes a turn; a show that lost its turn mounts nothing */
  private turn = 0;

  constructor(private readonly holder: IModulesHolder) {}

  /**
   * Put the spec's tree into the provider's element. Resolves `true` when the tree is showing,
   * `false` when the call was superseded (a newer show, cancel or dispose) or the element was
   * gone; rejects only for a failure that is CURRENT — a superseded failure concerns no one.
   */
  async show(spec: IMountSpec, element: () => HTMLElement | null): Promise<boolean> {
    const turn = ++this.turn;
    const current = element();
    if (!current) return false;
    // An element the panel replaced looks exactly like a form that renders nothing: the old
    // application keeps writing into a node no longer in the document. A different ROOT — a
    // provider on another binding — is a second reason to start over; different HOST CONTRACTS
    // and a different PREVIEW declaration are the others: both are consumed ONCE, at mount (the
    // contracts read, the services registered into the newborn container), so new ones can only
    // take effect in a new application. Hosts keep both objects' identity stable for as long as
    // they mean the same thing.
    if (this.app
      && (this.app.root !== spec.rootReference || this.app.element !== current
        || this.app.host !== spec.host || this.app.preview !== spec.preview)) {
      this.app.handle.unmount();
      this.app = null;
    }
    if (this.app) {
      this.app.handle.render(spec.tree);
      return true;
    }
    let root;
    try {
      // the fallback rides along: the tree renderer reads it from the holder WITHOUT loading
      // (it must not throw while handling an error), so it has to be there before anything fails
      [root] = await Promise.all([
        loadModule(this.holder, spec.rootReference),
        loadModule(this.holder, HOST_FALLBACK),
      ]);
    } catch (caught) {
      if (turn !== this.turn) return false;
      throw Errors.toError(caught);
    }
    const module = root?.module as IRootComponentModule | undefined;
    if (typeof module?.mount !== 'function') {
      if (turn !== this.turn) return false;
      throw new Error(`host: ${spec.rootReference} cannot mount anything`);
    }
    const fresh = element();
    if (turn !== this.turn || !fresh) return false;
    this.app = {
      root: spec.rootReference,
      element: fresh,
      host: spec.host,
      preview: spec.preview,
      handle: module.mount(fresh, { tree: spec.tree, host: spec.host, preview: spec.preview }),
    };
    return true;
  }

  /** forget any show still in flight — whatever supersedes it is already on its way */
  cancel(): void {
    this.turn++;
  }

  dispose(): void {
    this.cancel();
    this.app?.handle.unmount();
    this.app = null;
  }
}
