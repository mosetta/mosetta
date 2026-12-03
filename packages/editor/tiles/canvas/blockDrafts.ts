// A page draft's preview-override rules for palette block drafts.
import { parsePreviewOverride, previewOverrideKey } from '@mosetta/content/preview';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import type { IPaletteDraft, IPaletteDrafts } from '../content/contentCommon';

const NONE: readonly IPaletteDraft[] = [];

function palettesWith(
  knownPalettes: ReadonlySet<string> | readonly string[] | undefined,
  namespace: string,
): ReadonlySet<string> {
  const set = new Set(knownPalettes);
  set.add(namespace);
  return set;
}

/** Reads and updates per-block palette-draft preview overrides on a page document. */
export class BlockDraftRules {
  static blockOf(reference: string): { namespace: string; name: string } | null {
    const parsed = parseBlueprintRef(reference);
    return parsed && parsed.version !== 'live' && parsed.facet === 'component'
      ? { namespace: parsed.pkg, name: parsed.tile }
      : null;
  }

  static draftsOfBlock(palettes: readonly IPaletteDrafts[], reference: string): readonly IPaletteDraft[] {
    const block = BlockDraftRules.blockOf(reference);
    const drafts = block && palettes.find((p) => p.palette === block.namespace)?.drafts.filter((d) => d.blocks.includes(block.name));
    return drafts?.length ? drafts : NONE;
  }

  static draftOfBlock(
    overrides: string | undefined,
    reference: string,
    knownPalettes?: ReadonlySet<string> | readonly string[],
  ): string | null {
    const block = BlockDraftRules.blockOf(reference);
    if (!block) return null;
    const rules = parsePreviewOverride(overrides, palettesWith(knownPalettes, block.namespace))?.rules ?? [];
    return (rules.find((r) => r.namespace === block.namespace && r.tile === block.name)
      ?? rules.find((r) => r.namespace === block.namespace && r.tile === null))?.draft ?? null;
  }

  static withBlockDraft(
    ...args: [overrides: string | undefined, reference: string, draft: string | null, knownPalettes?: ReadonlySet<string> | readonly string[]]
  ): string | null {
    const [overrides, reference, draft, knownPalettes] = args;
    const block = BlockDraftRules.blockOf(reference);
    if (!block) return overrides ?? null;
    const rules = (parsePreviewOverride(overrides, palettesWith(knownPalettes, block.namespace))?.rules ?? [])
      .filter((r) => !(r.namespace === block.namespace && r.tile === block.name));
    return previewOverrideKey(draft === null ? rules : [...rules, { namespace: block.namespace, tile: block.name, draft }]) || null;
  }
}
