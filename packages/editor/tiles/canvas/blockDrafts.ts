// A page draft's preview-override rules for palette block drafts.
import { parsePreviewOverride, previewOverrideKey } from '@mosetta/content/preview';
import type { IPaletteDraft, IPaletteDrafts } from '../content/contentCommon';

const NONE: readonly IPaletteDraft[] = [];
const BLOCK_RE = /^_ns_([a-z0-9][a-z0-9-]*)_t_component_n_([a-z][A-Za-z0-9]*)_v_[A-Za-z0-9_]+$/;

/** Reads and updates per-block palette-draft preview overrides on a page document. */
export class BlockDraftRules {
  static blockOf(reference: string): { namespace: string; name: string } | null {
    const match = BLOCK_RE.exec(reference);
    return match ? { namespace: match[1], name: match[2] } : null;
  }

  static draftsOfBlock(palettes: readonly IPaletteDrafts[], reference: string): readonly IPaletteDraft[] {
    const block = BlockDraftRules.blockOf(reference);
    const drafts = block && palettes.find((p) => p.palette === block.namespace)?.drafts.filter((d) => d.blocks.includes(block.name));
    return drafts?.length ? drafts : NONE;
  }

  static draftOfBlock(overrides: string | undefined, reference: string): string | null {
    const block = BlockDraftRules.blockOf(reference);
    if (!block) return null;
    const rules = parsePreviewOverride(overrides)?.rules ?? [];
    return (rules.find((r) => r.namespace === block.namespace && r.tile === block.name)
      ?? rules.find((r) => r.namespace === block.namespace && r.tile === null))?.draft ?? null;
  }

  static withBlockDraft(overrides: string | undefined, reference: string, draft: string | null): string | null {
    const block = BlockDraftRules.blockOf(reference);
    if (!block) return overrides ?? null;
    const rules = (parsePreviewOverride(overrides)?.rules ?? []).filter((r) => !(r.namespace === block.namespace && r.tile === block.name));
    return previewOverrideKey(draft === null ? rules : [...rules, { namespace: block.namespace, tile: block.name, draft }]) || null;
  }
}

/** @deprecated Use BlockDraftRules.draftsOfBlock(...) instead. */
export function draftsOfBlock(palettes: readonly IPaletteDrafts[], reference: string): readonly IPaletteDraft[] {
  return BlockDraftRules.draftsOfBlock(palettes, reference);
}

/** @deprecated Use BlockDraftRules.draftOfBlock(...) instead. */
export function draftOfBlock(overrides: string | undefined, reference: string): string | null {
  return BlockDraftRules.draftOfBlock(overrides, reference);
}

/** @deprecated Use BlockDraftRules.withBlockDraft(...) instead. */
export function withBlockDraft(overrides: string | undefined, reference: string, draft: string | null): string | null {
  return BlockDraftRules.withBlockDraft(overrides, reference, draft);
}
