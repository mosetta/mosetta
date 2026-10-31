// A PREVIEW OVERRIDE (ADR-0076): a look at the site with some of its blocks taken from DRAFT BUILDS
// of its tile palettes — `acme.button:12` (the block `button` of the palette `acme` as draft #12
// built it), `acme:12` (every block of draft #12). A block is overridden by its NAME: a page may
// name the button at any version, the look shows the draft's. Every side of the block goes along —
// its component, editor, server and ssr modules — and the packages they need.
//
// The host vouches for an override (it decides who may look so) and says it to the runner in its own
// header; the runner lays the drafts named over their palettes for that request only: a draft is
// `drafts/<n>/` in the palette's own stores, a code source of its own (`<brand>/drafts/<n>`). The
// site's isolate is told which blocks to lead to their draft version, and does so where it aligns
// every page (versionAlignment.ts).
import type { IStoreConnector } from '@mosetta/stores';
import type { ITileDescriptor } from './scriptEntries';

/** the host's word naming the overrides of this request — stripped from everything arriving from outside */
export const PREVIEW_OVERRIDE_HEADER = 'x-mosetta-preview-override';

/** the address parameter that turns an override on (`off` turns it off) */
export const PREVIEW_OVERRIDE_PARAM = 'previewOverride';

const NAMESPACE = '[a-z0-9][a-z0-9-]{0,62}';
const RULE_RE = new RegExp(`^(${NAMESPACE})(?:\\.([a-z][A-Za-z0-9]{0,63}))?:([1-9][0-9]{0,8})$`);
const RULES_MAX = 32;

/** one rule: a block (or every block, `tile` null) of a palette, from one of its drafts */
export interface IOverrideRule {
  readonly namespace: string;
  readonly tile: string | null;
  readonly draft: number;
}

export interface IPreviewOverride {
  readonly rules: readonly IOverrideRule[];
  /** the rules in one order, one spelling — what names the look */
  readonly key: string;
}

const ruleText = (rule: IOverrideRule): string => `${rule.namespace}${rule.tile ? `.${rule.tile}` : ''}:${rule.draft}`;

/** the rules of an override, or null — not one (an unknown spelling is refused whole) */
export function parsePreviewOverride(text: string | null | undefined): IPreviewOverride | null {
  if (!text) return null;
  const parts = text.split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length || parts.length > RULES_MAX) return null;
  const rules = new Map<string, IOverrideRule>();
  for (const part of parts) {
    const match = RULE_RE.exec(part);
    if (!match) return null;
    const rule = { namespace: match[1], tile: match[2] ?? null, draft: Number(match[3]) };
    rules.set(`${rule.namespace}.${rule.tile ?? '*'}`, rule);
  }
  const sorted = [...rules.values()].sort((a, b) => ruleText(a).localeCompare(ruleText(b)));
  return { rules: sorted, key: sorted.map(ruleText).join(',') };
}

/** the code source a draft is read from */
export const draftSourceOf = (namespace: string, draft: number): string => `${namespace}/drafts/${draft}`;

/** the drafts an override reads, once each */
function draftsOf(override: IPreviewOverride): { namespace: string; draft: number }[] {
  const seen = new Map<string, { namespace: string; draft: number }>();
  for (const { namespace, draft } of override.rules) seen.set(draftSourceOf(namespace, draft), { namespace, draft });
  return [...seen.values()];
}

/**
 * The stores of the drafts an override names: each a store of the palette it is a draft of, a
 * folder down (`drafts/<n>/`), as a code source of its own. A namespace that is none of this site's
 * palettes has no drafts here; a store reached by capability cannot be folded and is left out.
 */
export function draftConnectorsOf(registry: readonly IStoreConnector[], override: IPreviewOverride): IStoreConnector[] {
  const out: IStoreConnector[] = [];
  for (const { namespace, draft } of draftsOf(override)) {
    const folder = `drafts/${draft}/`;
    for (const entry of registry) {
      if (entry.source !== namespace || (entry.store !== 'public-code' && entry.store !== 'private-code')) continue;
      const { connector } = entry;
      const folded = connector.transport === 'web' ? { ...connector, url: `${connector.url.replace(/\/?$/, '/')}${folder}` }
        : connector.transport === 's3' ? { ...connector, prefix: `${connector.prefix ?? ''}${folder}` }
          : null;
      if (folded) out.push({ name: `${entry.name}:draft-${draft}`, store: entry.store, intent: 'read', connector: folded, source: draftSourceOf(namespace, draft) });
    }
  }
  return out;
}

const TILE_ID_RE = /^_ns_([a-z0-9][a-z0-9-]*)_t_([a-z][A-Za-z0-9]*)_n_([A-Za-z0-9]+)_v_([A-Za-z0-9_]+)$/;
const COMPONENT_ID_RE = /^_ns_([a-z0-9][a-z0-9-]*)_t_component_n_([A-Za-z0-9]+)_v_([A-Za-z0-9_]+)$/;

/**
 * What a draft brings to a look: the blocks its rules name — every side of each — and the packages
 * they need, as the draft's own catalogs hold them. Nothing else of the draft is laid over.
 */
export function overlayOf<T extends ITileDescriptor>(override: IPreviewOverride, namespace: string, draft: number, catalogs: { public: readonly T[]; private: readonly T[] }): { public: T[]; private: T[] } {
  const rules = override.rules.filter((rule) => rule.namespace === namespace && rule.draft === draft);
  const whole = rules.some((rule) => rule.tile === null);
  const named = new Set(rules.flatMap((rule) => (rule.tile ? [rule.tile] : [])));
  const all = [...catalogs.public, ...catalogs.private];
  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const wanted = new Set<string>();
  const want = (id: string): void => {
    if (wanted.has(id)) return;
    const entry = byId.get(id);
    if (!entry) return;
    wanted.add(id);
    for (const dep of entry.dependencies ?? []) want(dep);
  };
  for (const entry of all) {
    const tile = TILE_ID_RE.exec(entry.id);
    if (!tile || tile[1] !== namespace || tile[2] === 'distribution') continue;
    if (whole || named.has(tile[3])) want(entry.id);
  }
  return { public: catalogs.public.filter((entry) => wanted.has(entry.id)), private: catalogs.private.filter((entry) => wanted.has(entry.id)) };
}

/** the blocks a look leads elsewhere: `<namespace>/<name>` → the version (as an id spells it) its draft built */
export type TOverrides = Readonly<Record<string, string>>;

/** the leads of a look, by the components its overlays brought */
export function overridesOf(overlays: readonly { public: readonly ITileDescriptor[] }[]): TOverrides {
  const leads: Record<string, string> = {};
  for (const overlay of overlays) {
    for (const entry of overlay.public) {
      const match = COMPONENT_ID_RE.exec(entry.id);
      if (match) leads[`${match[1]}/${match[2]}`] = match[3];
    }
  }
  return leads;
}

/** a module reference as the look leads it: a block overridden — at its draft's version */
export function overriddenReference(reference: string, overrides: TOverrides): string {
  const match = TILE_ID_RE.exec(reference);
  const version = match ? overrides[`${match[1]}/${match[3]}`] : undefined;
  return version && version !== match![4] ? reference.slice(0, reference.length - match![4].length) + version : reference;
}

/** the document with its overridden blocks led to their drafts */
export function withOverrides<TDoc>(doc: TDoc, overrides: TOverrides | undefined): TDoc {
  if (!overrides || !Object.keys(overrides).length) return doc;
  let changed = false;
  const visit = (node: Record<string, unknown>): Record<string, unknown> => {
    const reference = typeof node.reference === 'string' ? overriddenReference(node.reference, overrides) : node.reference;
    const children = Array.isArray(node.children) ? (node.children as Record<string, unknown>[]).map(visit) : undefined;
    const same = reference === node.reference && (!children || children.every((child, i) => child === (node.children as unknown[])[i]));
    if (same) return node;
    changed = true;
    return { ...node, reference, ...(children ? { children } : {}) };
  };
  const led = visit(doc as unknown as Record<string, unknown>);
  return changed ? led as unknown as TDoc : doc;
}
