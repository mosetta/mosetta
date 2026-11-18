/** Preserve an unresolved creation attempt across reloads without storing interview answers. */
export interface ICreationAttempt { readonly requestId: string; complete(): void }
const pending = new Map<string, string>();
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)])) : value;
export async function creationAttempt(personId: string, operation: 'create' | 'move-in', intent: object): Promise<ICreationAttempt> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical([personId, operation, intent]))));
  const key = 'mosetta.creation.' + Array.from(new Uint8Array(bytes), (part) => part.toString(16).padStart(2, '0')).join('');
  let storage: Storage | null = null;
  try {
    storage = sessionStorage;
  } catch { /* A denied browser storage still keeps this page's attempt. */ }
  let saved = pending.get(key);
  try {
    saved ??= storage?.getItem(key) ?? undefined;
  } catch { /* Keep the event-local value. */ }
  const requestId = saved && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(saved) ? saved : crypto.randomUUID();
  pending.set(key, requestId);
  try {
    storage?.setItem(key, requestId);
  } catch { /* A denied storage must not make a new attempt on retry. */ }
  return { requestId, complete: () => {
    pending.delete(key);
    try {
      storage?.removeItem(key);
    } catch { /* The completed Root receipt remains safe to revisit. */ }
  } };
}
