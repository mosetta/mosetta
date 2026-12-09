// WHICH blocks a text paste becomes: the splitter needs full references (namespace, name,
// version), and it must not guess them. Two sources, in order: the catalog the palette has in
// hand (registered here when it arrives), and the page itself — a document that already shows a
// @mosetta/ui-kit-react block names the version to use. Neither → the paste is declined with a hint.
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { compareVersions } from '@mosetta/content';
import type { ICatalogEntry, IBlueprintNodeDoc } from '@mosetta/content';
import { formatBlueprintRef, parseBlueprintRef } from '@mosetta/runtime/naming';
import type { IBlockVocabulary } from './pasteText';

const UI_NAMESPACE = '@mosetta/ui-kit-react';
const NAMES: (keyof IBlockVocabulary)[] = ['heading', 'text', 'list', 'item', 'quote'];

const reference = (version: string, name: string) => formatBlueprintRef({ pkg: UI_NAMESPACE, version, tile: name });

const vocabularyAt = (version: string): IBlockVocabulary => Object.fromEntries(NAMES.map((name) => [name, reference(version, name)])) as unknown as IBlockVocabulary;

/**
 * The ui-kit version the catalog ships, when every text block is there at that version — the
 * highest such version wins. Taken from the entries' own ids (the canonical encoding of the
 * version lives there; the reference's `version` is the dotted form).
 */
export function vocabularyFromCatalog(entries: readonly ICatalogEntry[]): IBlockVocabulary | null {
  const byVersion = new Map<string, Partial<Record<keyof IBlockVocabulary, string>>>();
  for (const e of entries) {
    if (e.reference.namespace !== UI_NAMESPACE || e.reference.type !== 'component') continue;
    if (!(NAMES as string[]).includes(e.reference.name)) continue;
    const names = byVersion.get(e.reference.version) ?? {};
    names[e.reference.name as keyof IBlockVocabulary] = e.id;
    byVersion.set(e.reference.version, names);
  }
  // the latest first — as versions, not as strings (0.0.10 is after 0.0.9)
  for (const version of [...byVersion.keys()].sort((a, b) => compareVersions(b, a))) {
    const names = byVersion.get(version)!;
    if (NAMES.every((name) => names[name])) return names as IBlockVocabulary;
  }
  return null;
}

/** the ui-kit version the PAGE already uses — the first @mosetta/ui-kit-react block met in document order */
export function vocabularyFromDoc(doc: IBlueprintNodeDoc): IBlockVocabulary | null {
  const walk = (node: IBlueprintNodeDoc): string | null => {
    const parsed = parseBlueprintRef(node.reference);
    if (parsed && parsed.pkg === UI_NAMESPACE && parsed.facet === 'component' && parsed.version !== 'live') {
      return parsed.version;
    }
    for (const child of node.children ?? []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  const version = walk(doc);
  return version ? vocabularyAt(version) : null;
}

/**
 * Held in ONE mutable holder per workbench: every palette that mounts publishes the catalog it
 * got — closing the palette and opening it again (or a second palette) publishes again, and a
 * container takes a token once. The latest catalog wins.
 */
interface IVocabularyHolder {
  current: IBlockVocabulary | null;
}

export const BLOCK_VOCABULARY_TOKEN = new SingleDiToken<IVocabularyHolder>('@mosetta/editor/block-vocabulary');

/** a palette calls this whenever its catalog is in: from then on a text paste knows its blocks */
export function publishVocabulary(di: DiContainer, entries: readonly ICatalogEntry[]): void {
  const vocab = vocabularyFromCatalog(entries);
  if (!vocab) return;
  if (!di.hasByToken(BLOCK_VOCABULARY_TOKEN)) di.registerValueOfToken(BLOCK_VOCABULARY_TOKEN, { current: null });
  di.getByToken(BLOCK_VOCABULARY_TOKEN).current = vocab;
}

export function vocabularyOf(di: DiContainer): IBlockVocabulary | null {
  return di.hasByToken(BLOCK_VOCABULARY_TOKEN) ? di.getByToken(BLOCK_VOCABULARY_TOKEN).current : null;
}
