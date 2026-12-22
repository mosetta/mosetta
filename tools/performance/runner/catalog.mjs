import { readdirSync } from 'node:fs';

// Each entry represents one completed operation, including all its HTTP calls.
export const mixV1 = [
  'catalog.ssr', 'catalog.read', 'editor.content.list-pages', 'catalog.order', 'workbench.open',
  'catalog.ssr', 'catalog.read', 'workbench.open', 'editor.content.list-pages', 'catalog.ssr',
];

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
  // Both projects get the entire mix, even if the mix length is even.
  if (!isolation) return [slot % 2, ids[Math.floor(slot / 2) % ids.length]];
  // A grows, B stays at one operation per second.
  const second = Math.floor(slot / target);
  return slot % target === 0 ? [1, ids[second % ids.length]] : [0, ids[(slot - second - 1) % ids.length]];
}
