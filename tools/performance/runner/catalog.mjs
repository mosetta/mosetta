import { readdirSync } from 'node:fs';

// Each entry represents one completed operation, including all its HTTP calls.
export const mixV1 = [
  'catalog.ssr', 'catalog.read', 'editor.content.list-pages', 'catalog.order', 'workbench.open',
  'catalog.ssr', 'catalog.read', 'workbench.open', 'editor.content.list-pages', 'catalog.ssr',
];

// Leave anonymous SSR at 15 calls/minute per site. Scale only signed-in work.
// Keep the original mix available to reproduce the public action limit.
export const mixV2 = mixV1.filter(id => id !== 'catalog.ssr');

export async function discover() {
  const cases = new Map();
  const root = new URL('../cases/', import.meta.url);
  for (const file of readdirSync(root, { recursive: true }).sort()) {
    if (!file.endsWith('.perf.mjs')) continue;
    const item = (await import(new URL(file, root))).default;
    if (!/^[a-z][a-z0-9.-]+$/.test(item.id) || !item.title || typeof item.execute !== 'function'
        || cases.has(item.id)) throw new Error('Invalid or duplicate case in ' + file);
    cases.set(item.id, item);
  }
  for (const id of mixV1) if (!cases.has(id)) throw new Error('Missing case for mix-v1: ' + id);
  return cases;
}

export function assignment(ids, slot, target, isolation) {
  const second = Math.floor(slot / target);
  const control = isolation && slot % target === 0;
  const project = isolation ? Number(control) : slot % 2;
  const ordinal = isolation ? (control ? second : slot - second - 1) : Math.floor(slot / 2);
  if (ids !== mixV2) return [project, ids[ordinal % ids.length]];

  // Reserve exactly one start every four seconds for each site's public HTML.
  // Removing those slots from the signed-in index preserves the full rotation.
  const interval = isolation ? (control ? 4 : 4 * (target - 1)) : 2 * target;
  if (ordinal % interval === 0) return [project, 'catalog.ssr'];
  return [project, ids[(ordinal - 1 - Math.floor(ordinal / interval)) % ids.length]];
}
