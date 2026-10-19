// A module's SIBLING by name: same namespace, same version — only the name swapped. How editor
// blocks address each other for the dock's open-by-reference: a module knows its own reference
// (useComponent), and its siblings shipped in the same build, so deriving is exact where a
// hard-coded reference would rot with every version bump.
import type { ITileReference } from '@mosetta/core';

export function siblingReference({ namespace, version }: ITileReference, name: string): string {
  return `_ns_${namespace}_t_component_n_${name}_v_${version}`;
}
