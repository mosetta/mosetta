import type { IExtensionSlotTarget, IVariantSlotSwitch } from '@mosetta/core';
import type { TWorkbenchRoles } from './workbench';
import type { IContentMeta } from './model';

// Catalog: built from the provider's three-tier catalog (`index.json` + `<pkg>@<ver>/manifest.json`).
export interface IModuleDescriptorReference {
  readonly namespace: string;
  readonly name: string;
  readonly type: string;
  readonly version: string;
}

export type TPreviewSizePreset = 'compact' | 'card' | 'wide';

export interface IPreviewSizeDimensions {
  readonly width: number;
  readonly height?: number;
}

export type TPreviewSize = TPreviewSizePreset | IPreviewSizeDimensions;

export interface IModuleDescriptor {
  readonly id: string;
  readonly reference: IModuleDescriptorReference;
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  /** A PAGE ROOT: the module a page names as its own root, not a block to place inside one. */
  readonly isRoot?: boolean;
  /** An INTERNAL block: a tool's own, placed by the platform's pages and never offered to an author. */
  readonly internal?: boolean;
  /** True when the tile ships a JSON Schema for its settings in `<tileBase>.component.json`. */
  readonly hasSettings?: boolean;
  /** Short one-line description of the tile (mirrored from `settings.description` when present). */
  readonly summary?: string;
  /** Optional inline JSON Schema of tile settings (enriched lazily from `<tileBase>.component.json`). */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Named UI extension slots this tile renders via `<ExtensionSlot>`. */
  readonly definesSlots?: readonly string[];
  /** Named UI extension slot this tile attaches to as a guest. */
  readonly extendsSlot?: IExtensionSlotTarget;
  /** Render only the selected child slot. The setting names a variant as `<palette>:<key>`. */
  readonly variantSlotSwitch?: IVariantSlotSwitch;
  /** Optimal preview stage size declared on the tile's editor side (`compact`, `card`, `wide`, or `{ width, height? }`). */
  readonly previewSize?: TPreviewSize;
  /** True when the tile requires per-visitor headers/cookies during SSR (disables shared HTML caching on pages using it). */
  readonly private?: boolean;
}

export interface ICatalogEntry extends IModuleDescriptor {
  /** a paired `editor`-facet module (same namespace+name+version) exists -> the editor has a settings form */
  readonly hasEditor: boolean;
  /** the block's icon (`<name>.icon.svg` beside its module), where it can be fetched; absent — none */
  readonly iconUrl?: string;
  /** the block's page (what its sides say of it in doc comments, as Markdown), where it can be fetched; absent — none */
  readonly docUrl?: string;
  /** URL of the per-tile descriptor (`<tileBase>.component.json`) carrying full `settings` schema, loaded lazily. */
  readonly settingsUrl?: string;
  /** Where the block's tile host keeps its public tiles, for a block of a host other than the primary. */
  readonly base?: string;
}

/** A PREFAB a library brings (the catalog names it beside its distribution's blocks). */
export interface ILibraryPrefabEntry {
  readonly namespace: string;
  readonly name: string;
  /** the distribution version that brought it */
  readonly version: string;
  /** what a page names to place it: `<pkg>@live/<name>/prefab` */
  readonly reference: string;
}

/** A DISTRIBUTION as its catalog entity describes it (`package.json` of its package). */
export interface IDistributionEntry {
  readonly id: string;
  readonly namespace: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly source?: string;
  readonly iconUrl?: string;
  readonly coverUrl?: string;
  readonly internal?: boolean;
  /** the distribution others are built on (the UI kit): always connected */
  readonly base?: boolean;
  /** what this version says it changed — its section of the distribution's CHANGELOG.md */
  readonly changes?: string;
  /** offered to other sites as a service: what it asks to call on a site that takes it */
  readonly service?: { readonly grant: readonly string[] };
  /** the parts it plays in a workbench (workbench.ts) */
  readonly workbench?: TWorkbenchRoles;
}

// Validation primitives shared by the zod factories and any plain-JS consumer (the node provider).
export const CANONICAL_REFERENCE_RE = /^(?!.*\.\.)(?:@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?@(?:live|[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\/(?!@)(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

// Entity names follow the module/prefab naming convention: lowerCamel, alphanumeric.
export const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

export function maxRevision(meta: IContentMeta): number | null {
  const revs = Object.keys(meta.versions).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return revs.length ? Math.max(...revs) : null;
}
