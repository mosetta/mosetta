import { formatBlueprintRef, isValidPackageName, parseBlueprintRef } from '@mosetta/core/naming';

const VERSION = /^\d+\.\d+\.\d+$/;
const ENTITY_NAME = /^[a-z][A-Za-z0-9]{0,199}$/;
const MAX_ENTRIES = 256;

/** Change only blueprint references when a build uses a different release version. */
function rebaseNode(node, rebase) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error('site-pages.json: invalid blueprint node');
  return {
    ...node,
    ...(typeof node.reference === 'string' ? { reference: rebase(node.reference) } : {}),
    ...(typeof node.fallback === 'string' ? { fallback: rebase(node.fallback) } : {}),
    ...(Array.isArray(node.children) ? { children: node.children.map((child) => rebaseNode(child, rebase)) } : {}),
  };
}

function rebaseEntry(entry, rebase) {
  const { kind, name, document } = entry ?? {};
  if ((kind !== 'pages' && kind !== 'prefabs') || typeof name !== 'string' || !ENTITY_NAME.test(name)
    || !document || typeof document !== 'object' || Array.isArray(document)
    || Object.keys(entry).some((key) => !['kind', 'name', 'locked', 'type', 'document'].includes(key))) {
    throw new Error('site-pages.json: each entry needs a valid kind, name, and document');
  }
  if (kind === 'pages') return { ...entry, document: rebaseNode(document, rebase) };
  if (!document.root || typeof document.root !== 'object' || Array.isArray(document.root)) {
    throw new Error(`site-pages.json: prefab ${name} needs a root document`);
  }
  return { ...entry, document: { ...document, root: rebaseNode(document.root, rebase) } };
}

/** Formats a root palette declaration for the exact immutable release being built. */
export function packPalettePages(declaration, { palette, version, packageVersion }) {
  if (!isValidPackageName(palette) || typeof version !== 'string' || !VERSION.test(version)) {
    throw new Error('site-pages.json: the palette needs a valid name and exact version');
  }
  if (declaration?.format !== 1 || declaration.palette !== undefined && declaration.palette !== palette
    || !Array.isArray(declaration.entries) || declaration.entries.length > MAX_ENTRIES) {
    throw new Error('site-pages.json: expected a format 1 declaration for this palette');
  }
  const sourceVersion = declaration.version ?? packageVersion;
  if (typeof sourceVersion !== 'string' || !VERSION.test(sourceVersion)) {
    throw new Error('site-pages.json: the source reference version must be X.Y.Z');
  }
  const rebase = (reference) => {
    const parsed = parseBlueprintRef(reference);
    if (sourceVersion === version || parsed?.pkg !== palette || parsed.version !== sourceVersion) return reference;
    return formatBlueprintRef({ ...parsed, version });
  };
  const entries = declaration.entries.map((entry) => rebaseEntry(entry, rebase));
  if (new Set(entries.map(({ kind, name }) => `${kind}/${name}`)).size !== entries.length) {
    throw new Error('site-pages.json: an entry name is declared twice in the same kind');
  }
  return `${JSON.stringify({ format: 1, palette, version, entries })}\n`;
}
