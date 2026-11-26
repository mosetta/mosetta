// A PAGE DRAFT'S BLOCKS FROM DRAFTS (ADR-0076): the page's draft names, in the preview-override
// rules (`acme.button:12`), the blocks its previews take from drafts of the site's palettes. The
// settings popover's version menu reads a block's choice here and writes it back — one rule a
// block; the version the page names is no rule at all.
import { parsePreviewOverride, previewOverrideKey } from '@mosetta/content/preview';
import type { IPaletteDraft, IPaletteDrafts } from '../content/contentCommon';

const NONE: readonly IPaletteDraft[] = [];

// a palette's block as a reference names it — a prefab, a tool's block or anything else has no drafts
const BLOCK_RE = /^_ns_([a-z0-9][a-z0-9-]*)_t_component_n_([a-z][A-Za-z0-9]*)_v_[A-Za-z0-9_]+$/;

const blockOf = (reference: string): { namespace: string; name: string } | null => {
  const match = BLOCK_RE.exec(reference);
  return match ? { namespace: match[1], name: match[2] } : null;
};

/** the drafts of a block its palette keeps, newest first */
export function draftsOfBlock(palettes: readonly IPaletteDrafts[], reference: string): readonly IPaletteDraft[] {
  const block = blockOf(reference);
  const drafts = block && palettes.find((p) => p.palette === block.namespace)?.drafts.filter((d) => d.blocks.includes(block.name));
  return drafts?.length ? drafts : NONE;
}

/** the draft the page's rules take a block from — its own rule, else its palette's whole draft — if any */
export function draftOfBlock(overrides: string | undefined, reference: string): string | null {
  const block = blockOf(reference);
  const rules = block ? parsePreviewOverride(overrides)?.rules ?? [] : [];
  return (rules.find((r) => r.namespace === block!.namespace && r.tile === block!.name)
    ?? rules.find((r) => r.namespace === block!.namespace && r.tile === null))?.draft ?? null;
}

/** the page's rules with a block taken from a draft, or given back to the version the page names (null) */
export function withBlockDraft(overrides: string | undefined, reference: string, draft: string | null): string | null {
  const block = blockOf(reference);
  if (!block) return overrides ?? null;
  const rules = (parsePreviewOverride(overrides)?.rules ?? []).filter((r) => !(r.namespace === block.namespace && r.tile === block.name));
  return previewOverrideKey(draft === null ? rules : [...rules, { namespace: block.namespace, tile: block.name, draft }]) || null;
}
