// A block's VARIANTS as the block's page shows them, and the PLAYGROUND's settings —
// plain logic, no react: what the page lists, and the store its form writes into.
//
// The list always starts with "Default" — the block as it is placed: its default settings, or, when
// its `preview` is a tree holding the block, the settings and contents shown there. The variants its
// editor facet declares follow, each over the defaults; one that names no contents holds Default's.
// Where the preview shows the block INSIDE something (an item in a list, a theme switch in a theme),
// every variant is shown in that very frame.
//
// The store is the contract a block's form already speaks (SETTINGS_DRAFT_TOKEN: a snapshot, a
// subscription, a shallow update) — over nothing but itself. No references, no uploads, no
// document: what is turned in the playground stays there.
import type { IBlueprintNode } from '@mosetta/core';
import type { IBlockVariant, TPreviewSpec } from '@mosetta/react/editor';
import type { ISettingsDraftContract } from '@mosetta/react/internal';
import { namespaceOfReference } from '@mosetta/content/units';
import { compareVersions, versionOfReference, withVersion } from '@mosetta/content';

export interface ISpecimen {
  readonly name: string;
  readonly description?: string;
  /** the block's whole settings: its defaults with the variant's over them */
  readonly settings: Record<string, unknown>;
  /** what the block holds */
  readonly children: readonly IBlueprintNode[];
}

/** what the page needs of a block's editor facet */
export interface IVariantSource {
  readonly preview?: TPreviewSpec;
  readonly variants?: readonly IBlockVariant[];
}

export const DEFAULT_VARIANT = 'Default';

/** a block at any version → the newest version of it the catalog offers; undefined — the catalog has none of it */
export type TLatestOf = (reference: string) => string | undefined;

const stripComponentFacet = (ref: string): string => (ref.endsWith('/component') ? ref.slice(0, -'/component'.length) : ref);

/** the newest version of every block among some catalog ids */
export function latestIn(ids: Iterable<string>): TLatestOf {
  const newest = new Map<string, string>();
  for (const id of ids) {
    const version = versionOfReference(id);
    if (!version) continue;
    const normalized = stripComponentFacet(id);
    const key = withVersion(normalized, '0');
    const held = newest.get(key);
    if (!held || compareVersions(version, versionOfReference(held) ?? '0') > 0) newest.set(key, normalized);
  }
  return (reference) => {
    const hit = newest.get(withVersion(stripComponentFacet(reference), '0'));
    if (!hit) return undefined;
    return reference.endsWith('/component') ? `${hit}/component` : hit;
  };
}

/**
 * A facet's trees AS THE SITE SERVES THEM: a distribution's preview and variants name blocks with
 * the version they were written at (`…_n_text_v_0_0_1`), and the facet of a later version still
 * says so. A block of the facet's own distribution is read at the facet's version; a block of
 * another distribution at the newest version the catalog offers (`latest`) — the version written
 * may be one built over a framework long gone, which fails on today's ("n is not a function").
 * Without a catalog, or one with none of it, the version written stays.
 */
export function atOwnVersion<T extends IVariantSource>(facet: T, reference: string, latest?: TLatestOf): T {
  const namespace = namespaceOfReference(reference);
  const version = versionOfReference(reference);
  if (!namespace || !version) return facet;
  const own = (nodes: readonly IBlueprintNode[]): IBlueprintNode[] => nodes.map((node) => ({
    ...node,
    reference: namespaceOfReference(node.reference) === namespace ? withVersion(node.reference, version) : latest?.(node.reference) ?? node.reference,
    children: own(node.children ?? []),
  }));
  return {
    ...facet,
    ...(typeof facet.preview === 'object' ? { preview: { ...facet.preview, children: own(facet.preview.children) } } : {}),
    ...(facet.variants ? { variants: facet.variants.map((variant) => (variant.children ? { ...variant, children: own(variant.children) } : variant)) } : {}),
  };
}

/** the block's node in a tree the page mounts, when no preview frame names one */
export const SPECIMEN_ID = '__specimen';

/** the block's node in a preview tree: the first one of its module, anywhere in it */
function blockIn(nodes: readonly IBlueprintNode[], reference: string): IBlueprintNode | undefined {
  for (const node of nodes) {
    if (node.reference === reference) return node;
    const inner = blockIn(node.children ?? [], reference);
    if (inner) return inner;
  }
  return undefined;
}

/** what the preview shows around the block — its tree, and which node of it is the block */
export interface IVariantFrame {
  readonly children: readonly IBlueprintNode[];
  readonly nodeId: string;
}

/** the frame the facet's preview puts the block in, or null — the block stands alone */
export function frameOf(reference: string, facet: IVariantSource | undefined): IVariantFrame | null {
  if (typeof facet?.preview !== 'object') return null;
  const node = blockIn(facet.preview.children, reference);
  return node ? { children: facet.preview.children, nodeId: node.id } : null;
}

/** the tree to mount: the specimen in its frame — or alone */
export function framed(frame: IVariantFrame | null, reference: string, specimen: Pick<ISpecimen, 'settings' | 'children'>): IBlueprintNode[] {
  const own = (id: string): IBlueprintNode => ({ id, reference, settings: specimen.settings, children: [...specimen.children] });
  if (!frame) return [own(SPECIMEN_ID)];
  const place = (nodes: readonly IBlueprintNode[]): IBlueprintNode[] => nodes.map((node) => (node.id === frame.nodeId
    ? { ...own(node.id), ...(node.slot !== undefined ? { slot: node.slot } : {}) }
    : { ...node, children: place(node.children ?? []) }));
  return place(frame.children);
}

/** the variants of the block `reference`, Default first */
export function specimensOf(reference: string, facet: IVariantSource | undefined, defaults: Record<string, unknown>): ISpecimen[] {
  const shown = typeof facet?.preview === 'object' ? blockIn(facet.preview.children, reference) : undefined;
  const base: ISpecimen = {
    name: DEFAULT_VARIANT,
    settings: { ...defaults, ...(shown?.settings ?? {}) },
    children: shown?.children ?? [],
  };
  const declared = (facet?.variants ?? [])
    .filter((variant) => typeof variant?.name === 'string' && variant.name.trim() !== '' && variant.name !== DEFAULT_VARIANT)
    .map((variant): ISpecimen => ({
      name: variant.name,
      ...(variant.description ? { description: variant.description } : {}),
      settings: { ...defaults, ...(variant.settings ?? {}) },
      children: variant.children ?? base.children,
    }));
  return [base, ...declared];
}

/**
 * What the playground's settings differ in from the defaults — the `settings` of a variant that
 * would show them. A setting the defaults do not have is kept; one equal to its default is not.
 */
export function settingsOver(settings: Record<string, unknown>, defaults: Record<string, unknown>): Record<string, unknown> {
  const over: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (JSON.stringify(value) !== JSON.stringify(defaults[key])) over[key] = value;
  }
  return over;
}

/**
 * The playground's settings as an entry of `variants`, in JSON — which is also an object literal,
 * so it pastes into an editor facet as it is
 */
export function variantSource(name: string, settings: Record<string, unknown>, defaults: Record<string, unknown>): string {
  return JSON.stringify({ name, settings: settingsOver(settings, defaults) }, null, 2);
}

/**
 * Whether a text is a VARIANT (variantSource): an object with a name and settings — which a page
 * would take for written words and paste as a paragraph of braces. The editor's paste refuses it
 * and points to "Copy block".
 */
export function isVariantSource(text: string): boolean {
  const trimmed = text.trim().replace(/,$/, '');
  if (!trimmed.startsWith('{')) return false;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const { name, settings } = value as { name?: unknown; settings?: unknown };
    return typeof name === 'string' && typeof settings === 'object' && settings !== null && !Array.isArray(settings);
  } catch {
    // fallback: non-JSON text is plain pasted copy, not a variant snippet
    return false;
  }
}

/**
 * The playground's settings: a store over itself, in the shape a block's form reads
 * (`useSettingsDraft`). `reset` puts a variant in — the form and the stage follow.
 */
export class PlaygroundDraft implements ISettingsDraftContract {
  private settings: Record<string, unknown>;

  private readonly listeners = new Set<() => void>();

  constructor(settings: Record<string, unknown>) {
    this.settings = settings;
  }

  snapshot = (): Record<string, unknown> => this.settings;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  update = (patch: Record<string, unknown>): void => {
    this.settings = { ...this.settings, ...patch };
    this.notify();
  };

  reset(settings: Record<string, unknown>): void {
    this.settings = settings;
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
