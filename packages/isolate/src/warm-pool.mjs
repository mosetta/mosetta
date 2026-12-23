// A cache entry owns one source generation. Count a pending primary immediately,
// before the factory or process startup can yield to another request.
export function warmCount(slot) {
  let n = slot.cache.size;
  for (const entry of slot.cache.values()) n += entry.spares.size;
  return n;
}

export function forget(slot, name) {
  const entry = slot.cache.get(name);
  if (!entry) return;
  slot.retired += 1 + entry.spares.size;
  slot.cache.delete(name);
}

export function generation(slot, name, factory, fresh) {
  let entry = !fresh && slot.cache.get(name);
  if (!entry) {
    entry = { source: Promise.resolve().then(factory), primary: null, pooled: false, spares: new Set(), active: 0 };
    if (!fresh) {
      slot.cache.set(name, entry);
      entry.source.catch(() => {
        if (slot.cache.get(name) === entry) slot.cache.delete(name);
      });
    }
  }
  entry.active++;
  return entry;
}

// An interrupted worker can still be unwinding. Never rebind its outbound ID.
// Promoting a spare preserves its current users and any in-flight response.
export function retireCode(slot, name, entry, code) {
  code.retired = true;
  if (slot.cache.get(name) !== entry) return;
  if (entry.primary === code) {
    const next = entry.spares.values().next().value;
    if (next) {
      entry.spares.delete(next);
      entry.primary = next;
    } else {
      slot.cache.delete(name);
    }
  } else if (!entry.spares.delete(code)) return;
  slot.retired++;
}

export function retiring(pool, slot) {
  return slot.runtime.dead || slot.admitted >= pool.maxRequestsPerProcess;
}

// Keep room for a different key on larger workers. Tiny pools retain their
// original one-primary/one-spare behavior. Draining processes cannot serve new calls.
export function canGrow(pool, slot, name) {
  const entry = slot.cache.get(name);
  if (warmCount(slot) + slot.retired >= pool.maxWarm) return false;
  if (entry && 1 + entry.spares.size >= Math.max(2, pool.maxWarm - 1)) return false;
  return withinKeyBudget(pool, slot.group, name);
}

function withinKeyBudget(pool, group, name) {
  let count = 0;
  for (const s of pool.slots) {
    if (retiring(pool, s)) continue;
    const current = s.cache.get(name);
    if (!current) continue;
    if (s.group !== group && current.spares.size) return false;
    count += 1 + current.spares.size;
  }
  return count < pool.perSite;
}

function byLoad(a, b) {
  return a.active - b.active || warmCount(a) - warmCount(b);
}

function canReuse(s, name, overlap) {
  const entry = s.cache.get(name);
  if (!overlap) return entry.active === 0 || entry.primary?.users === 0;
  // Reservations cover the interval before the worker has its first user.
  return entry.active < 1 + entry.spares.size;
}

// undefined asks the caller to start a process, null reports saturation.
export function selectSlot(pool, live, name, fresh, policy) {
  const room = live.filter(s => s.active < pool.maxActive);
  const canStart = pool.slots.length < pool.maxProcesses ||
    pool.slots.some(s => !s.active && retiring(pool, s));
  if (!fresh && live.some(s => s.cache.has(name))) {
    const overlap = policy.warmOverlap === true && pool.maxSubrequests != null;
    const warm = room.filter(s => s.cache.has(name)).sort(byLoad);
    const idle = warm.find(s => canReuse(s, name, overlap));
    if (idle) return idle;
    if (!overlap) return warm[0] ?? null;
    const growing = room.filter(s => canGrow(pool, s, name)).sort(byLoad);
    const other = growing.find(s => !s.cache.has(name));
    if (other && (!warm.length || other.active < warm[0].active)) return other;
    // Spread even a small burst across CPUs before adding more copies on one.
    if (canStart && withinKeyBudget(pool, live[0].group, name)) return undefined;
    if (growing.length || warm.length) return growing[0] ?? warm[0];
    // The home processes have no active slots. Another compatible process
    // can still run an opt-in one-shot without taking a named cache entry.
    return room.length ? { oneShot: room.sort(byLoad)[0] } : null;
  }
  const available = room.filter(s => fresh || warmCount(s) + s.retired < pool.maxWarm).sort(byLoad);
  if (!available.length) return undefined;
  if (!canStart || (!available[0].active && (fresh || !warmCount(available[0])))) return available[0];
  return undefined;
}
