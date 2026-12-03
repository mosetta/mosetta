import { formatBlueprintRef, formatTileId, isValidPackageName, parseBlueprintRef, parseTileId } from '@mosetta/core/naming';

// OPENING A PREVIEW — a page's draft or revision (`?previewToken=`) — from the workbench. A preview
// opens by a key in its link (a VIEW KEY the site signs), never by who is asking: the workbench's
// own previews (the canvas, a version opened in a tab) go through the host's open address, which
// makes the key for a signed-in editor and leads on to the preview's link with it. Where no keys
// are kept (dev), the same address leads straight on.

/** the host's address the workbench opens a preview through */
export const PREVIEW_OPEN_PATH = '/__mosetta__/preview/open';

/** the parameters of the open address itself — every other goes on to the preview */
const OWN = new Set(['previewToken', 'path', 'previewGrant']);

const TOKEN_RE = /^[A-Za-z0-9.-]{3,160}$/;
const PATH_RE = /^\/[^?#\s]*$/;

/** Resolve a page name only on the origin which authorized the preview. */
export function previewPageUrl(path: string, origin: URL): URL | null {
  if (!PATH_RE.test(path) || path.startsWith('//') || path.includes('\\')) return null;
  const target = new URL(path, origin);
  return target.origin === origin.origin ? target : null;
}

/** the workbench's way to a preview: the open address, `extra` going on to the preview (the canvas's editorBridge) */
export function previewOpenHref(previewToken: string, path: string, extra: Readonly<Record<string, string>> = {}): string {
  const query = new URLSearchParams({ previewToken, path, ...extra });
  return `${PREVIEW_OPEN_PATH}?${query.toString()}`;
}

/** the workbench's way to a look at a page with draft blocks — the rules, or none chosen yet */
export function lookOpenHref(path: string, rules = ''): string {
  return `${PREVIEW_OPEN_PATH}?${new URLSearchParams({ path, previewOverride: rules }).toString()}`;
}

/**
 * The preview an open request leads to — its own address, the request's other parameters along
 * (a look's rules among them), no key yet — or null. A page's draft (`previewToken`), a look at a
 * page (`previewOverride`), or both.
 */
export function previewOpenTarget(url: URL): URL | null {
  const previewToken = url.searchParams.get('previewToken');
  const path = url.searchParams.get('path') ?? '/';
  if (previewToken === null && !url.searchParams.has('previewOverride')) return null;
  const target = previewPageUrl(path, url);
  if (!target || (previewToken !== null && !TOKEN_RE.test(previewToken))) return null;
  if (previewToken !== null) target.searchParams.set('previewToken', previewToken);
  for (const [name, value] of url.searchParams) if (!OWN.has(name)) target.searchParams.set(name, value);
  return target;
}

// A LOOK WITH OVERRIDES: some blocks of a site taken from DRAFT BUILDS of its tile
// palettes — `acme.button:pr-42-v2` (the block `button` of the palette `acme` from draft `pr-42-v2`),
// `acme:pr-42-v2` (every block of draft `pr-42-v2`), several comma-separated. A block is overridden
// by its NAME: a page may name it at any version, the look shows the draft's. The runner lays the
// drafts over their palettes (@mosetta/server/previewOverride); the page's references are led here.

/** the address parameter that turns an override on (`off` turns it off) */
export const PREVIEW_OVERRIDE_PARAM = 'previewOverride';

/** a draft's immutable revision id (e.g. `pr-42-v2`, `agent-john-v1`, `local-main-v3`) */
export const DRAFT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const OVERRIDE_TILE_RE = /^[a-z0-9][A-Za-z0-9_-]*(?:\/[a-z0-9][A-Za-z0-9_-]*)*$/;
const RULES_MAX = 32;

/** one rule: a block (or every block, `tile` null) of a palette, from one of its drafts */
export interface IOverrideRule {
  readonly namespace: string;
  readonly tile: string | null;
  readonly draft: string;
}

export interface IPreviewOverride {
  readonly rules: readonly IOverrideRule[];
  /** the rules in one order, one spelling — what names the look */
  readonly key: string;
}

const ruleText = (rule: IOverrideRule): string => `${rule.namespace}${rule.tile ? `.${rule.tile}` : ''}:${rule.draft}`;

function parseRulePart(part: string, knownSet?: ReadonlySet<string>): IOverrideRule | null {
  const colon = part.indexOf(':');
  if (colon <= 0) return null;
  const left = part.slice(0, colon);
  const draft = part.slice(colon + 1);
  if (!DRAFT_ID_RE.test(draft)) return null;
  if (knownSet?.has(left) && isValidPackageName(left)) {
    return { namespace: left, tile: null, draft };
  }
  let searchFrom = 0;
  if (left.startsWith('@')) {
    const slash = left.indexOf('/');
    if (slash <= 1) return null;
    searchFrom = slash + 1;
  }
  const dot = left.lastIndexOf('.');
  const hasTile = dot >= searchFrom;
  const namespace = hasTile ? left.slice(0, dot) : left;
  const tile = hasTile ? left.slice(dot + 1) : null;
  if (!isValidPackageName(namespace)) return null;
  if (tile !== null && (tile.length > 128 || tile.includes('..') || !OVERRIDE_TILE_RE.test(tile))) return null;
  return { namespace, tile, draft };
}

/** the rules of an override, or null — not one (an unknown spelling is refused whole) */
export function parsePreviewOverride(
  text: string | null | undefined,
  knownPalettes?: ReadonlySet<string> | readonly string[],
): IPreviewOverride | null {
  if (!text) return null;
  const knownSet = knownPalettes
    ? (knownPalettes instanceof Set ? knownPalettes : new Set(knownPalettes as readonly string[]))
    : undefined;
  const parts = text.split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length || parts.length > RULES_MAX) return null;
  const rules = new Map<string, IOverrideRule>();
  for (const part of parts) {
    const rule = parseRulePart(part, knownSet);
    if (!rule) return null;
    rules.set(`${rule.namespace}.${rule.tile ?? '*'}`, rule);
  }
  const sorted = [...rules.values()].sort((a, b) => ruleText(a).localeCompare(ruleText(b)));
  return { rules: sorted, key: sorted.map(ruleText).join(',') };
}

/** the rules in their one spelling — what a link and a cookie carry */
export const previewOverrideKey = (rules: readonly IOverrideRule[]): string => parsePreviewOverride(
  rules.map(ruleText).join(','),
  new Set(rules.map((r) => r.namespace)),
)?.key ?? '';

/** the blocks a look leads elsewhere: `<namespace>/<name>` → the version (as an id spells it) its draft built */
export type TOverrides = Readonly<Record<string, string>>;

/** a module reference as the look leads it: a block overridden — at its draft's version */
export function overriddenReference(reference: string, overrides: TOverrides): string {
  const parsed = parseBlueprintRef(reference);
  if (!parsed || parsed.version === 'live' || parsed.facet === 'distribution' || parsed.facet === 'prefab') {
    return reference;
  }
  const version = overrides[`${parsed.pkg}/${parsed.tile}`];
  if (!version || version === parsed.version) return reference;
  const next = { ...parsed, version };
  return parseTileId(reference) ? formatTileId(next) : formatBlueprintRef(next);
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
