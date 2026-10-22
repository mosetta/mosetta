// The MOUNTER's mechanism: instancing someone else's application into an element — plain logic,
// because nothing about it is react (code-conventions §7a). The DI face lives next door in
// treeMounter.ts, the react adapter is useMountedTree; this file depends on neither, so any
// binding — or a unit test — can drive it directly.
//
// What a MountedTree keeps is ONE application: a new spec with the same root hands the running
// application a new tree (IMountHandle.render), and only a different ROOT — a provider on another
// binding — or a different element is worth building a new application for.
import { Errors } from '@mosetta/core';
import type { DiContainer } from '@mosetta/di';
import type { ITilesHolder, IMountPreview } from '@mosetta/runtime/client';
import type { IMountHandle, IRootComponentSide } from '@mosetta/react';
import type { IBlueprintNode } from '@mosetta/core';

/**
 * What a HOST shows in place of anything it mounted that failed to render: the editor's own
 * fallback, at the editor's own version (`editor` — its reference, as `useComponent` names it).
 */
export const hostFallbackOf = (editor: { namespace: string; version: string }): string => `_ns_${editor.namespace}_t_component_n_hostFallback_v_${editor.version}`;

export interface IMountSpec {
  /** the root module that will mount this tree — its binding is what actually renders */
  readonly rootReference: string;
  readonly tree: IBlueprintNode;
  /** the specimen declaration for the mounted application's container (IMountOptions.preview) */
  readonly preview?: IMountPreview;
}

/** the synthetic page a host mounts: its root, its fallback (hostFallbackOf), and the subject inside */
export function hostedPage(rootReference: string, children: readonly IBlueprintNode[], fallback: string): IBlueprintNode {
  return {
    id: '__hosted',
    reference: rootReference,
    children: children as IBlueprintNode[],
    ...{ pattern: '/', fallback },
  };
}

/** the fallback a hosted page names, if any */
const fallbackOf = (tree: IBlueprintNode): string | null => {
  const named = (tree as { fallback?: unknown }).fallback;
  return typeof named === 'string' ? named : null;
};

export async function loadModule(holder: ITilesHolder, reference: string, base?: string) {
  const loaded = holder.loadModule ? await holder.loadModule(reference, base) : holder.getModule(reference);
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
    preview?: IMountPreview;
    handle: IMountHandle;
  } | null = null;

  /** every show takes a turn; a show that lost its turn mounts nothing */
  private turn = 0;

  constructor(
    private readonly holder: ITilesHolder,
    /** the HOST application's container — every mounted application gets it (the Unity door) */
    private readonly parentDi?: DiContainer,
  ) {}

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
    // provider on another binding — is a second reason to start over, and a different PREVIEW
    // declaration is the third: it is consumed ONCE, at mount (its services register into the
    // newborn container), so a new one can only take effect in a new application. Hosts keep the
    // declaration's identity stable for as long as they mean the same thing.
    if (this.app
      && (this.app.root !== spec.rootReference || this.app.element !== current
        || this.app.preview !== spec.preview)) {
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
      const fallback = fallbackOf(spec.tree);
      [root] = await Promise.all([
        loadModule(this.holder, spec.rootReference),
        fallback ? loadModule(this.holder, fallback) : undefined,
      ]);
    } catch (caught) {
      if (turn !== this.turn) return false;
      throw Errors.toError(caught);
    }
    const module = root?.module as IRootComponentSide | undefined;
    if (typeof module?.mount !== 'function') {
      if (turn !== this.turn) return false;
      throw new Error(`host: ${spec.rootReference} cannot mount anything`);
    }
    const fresh = element();
    if (turn !== this.turn || !fresh) return false;
    this.app = {
      root: spec.rootReference,
      element: fresh,
      preview: spec.preview,
      handle: module.mount(fresh, { tree: spec.tree, preview: spec.preview, parentDi: this.parentDi }),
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
