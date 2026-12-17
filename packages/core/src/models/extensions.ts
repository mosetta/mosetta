/**
 * @doc Cross-palette extension descriptors
 *
 * Namespaced identifiers and typed metadata for UI extension slots (`definesSlots` / `extendsSlot`)
 * and data extension points (`provides`). Names use lowercase dotted segments such as
 * `workbench.home.banners` or `mosetta.entity-badges` so any palette can define its own contracts
 * without a central protocol registry.
 */

const EXTENSION_NAME_RE = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;
const MAX_EXTENSION_NAME_LENGTH = 128;

/** Declaration on a guest tile that attaches it to a host tile's named `<ExtensionSlot>`. */
export interface IExtensionSlotTarget {
  /** Namespaced slot name declared by a host tile (for example `'workbench.home.banners'`). */
  readonly target: string;
  /** Optional sort order within the slot (lower renders first; defaults to `0`). */
  readonly order?: number;
}

/** The setting that names the selector-owned variant and the optional fallback slot setting. */
export interface IVariantSlotSwitch {
  readonly settingKey: string;
  readonly defaultBranchKey?: string;
}

/** Resolved guest tile entry stamped into a page's runtime envelope for a slot. */
export interface IResolvedExtension {
  /** Canonical component tile reference (`<pkg>@<ver>/<tile>/component`). */
  readonly reference: string;
  /** Owning palette package name (for example `'@mosetta/telemetry'`). */
  readonly palette: string;
  /** Effective sort order (default `0`). */
  readonly order: number;
}

/** Map of `<ExtensionSlot name>` to ordered guest tiles resolved for the current render. */
export type TExtensionSlotMap = Readonly<Record<string, readonly IResolvedExtension[]>>;

/** Kind of cross-palette extension controlled by a project owner. */
export type TExtensionKind = 'slot' | 'point';

/** Disabled cross-palette extension toggle key. */
export interface IDisabledExtension {
  readonly palette: string;
  readonly kind: TExtensionKind;
  readonly name: string;
  readonly source?: string;
}

/** Validates a namespaced extension slot or data extension point identifier. */
export function isValidExtensionName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= MAX_EXTENSION_NAME_LENGTH
    && EXTENSION_NAME_RE.test(value);
}

/** Validates and normalizes `definesSlots` from a tile descriptor or component definition. */
export function parseDefinesSlots(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (!isValidExtensionName(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** Validates and normalizes `extendsSlot` from a tile descriptor or component definition. */
export function parseExtendsSlot(raw: unknown): IExtensionSlotTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { target, order } = raw as { target?: unknown; order?: unknown };
  if (!isValidExtensionName(target)) return null;
  if (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order))) return null;
  return order !== undefined ? { target, order } : { target };
}

/** Validates and normalizes a `provides` declaration (`string | readonly string[]`). */
export function parseExtensionPoints(raw: unknown): readonly string[] | null {
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : null;
  if (!list) return null;
  const out: string[] = [];
  for (const item of list) {
    if (!isValidExtensionName(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}
