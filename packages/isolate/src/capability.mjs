// The token carries no authority across serialization. Only this host can
// associate its identity with the original, explicitly selected functions.
class Capability {}
const targets = new WeakMap();
const reserved = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  'prototype',
  'then',
  'env',
  'ctx',
  'connect',
  'scheduled',
  'queue',
  'email',
  'tail',
  'trace',
  'tailStream',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
]);

function checkName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z_$][a-zA-Z_$0-9]*$/.test(name) || reserved.has(name))
    throw TypeError('Invalid or reserved capability method');
}

export function capability(methods) {
  if (!methods || typeof methods !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(methods)))
    throw TypeError('Expected a record of capability methods');
  const target = new Map();
  for (const key of Reflect.ownKeys(methods)) {
    checkName(key);
    const descriptor = Object.getOwnPropertyDescriptor(methods, key);
    if (!descriptor?.enumerable || typeof descriptor.value !== 'function')
      throw TypeError('Expected a capability method');
    target.set(key, descriptor.value.bind(methods));
  }
  if (!target.size) throw TypeError('Expected at least one capability method');
  const token = Object.freeze(new Capability());
  targets.set(token, target);
  return token;
}

export function bindingsFor(capabilities) {
  if (capabilities === undefined) return undefined;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))
    throw TypeError('Expected a record of capabilities');
  return Object.fromEntries(
    Object.entries(capabilities).map(([name, value]) => {
      if (!name || name === '__proto__') throw TypeError('Invalid capability binding');
      return [name, targets.has(value) ? value : capability(value)];
    })
  );
}

export function methodsFor(value, selected) {
  const declared = targets.get(value);
  if (selected == null || value == null) return declared ?? null;
  if (!Array.isArray(selected)) throw TypeError('Unknown capability type');
  const target = new Map();
  for (const key of selected) {
    checkName(key);
    const method = declared ? declared.get(key) : value[key];
    if (typeof method === 'function') target.set(key, declared ? method : method.bind(value));
  }
  if (declared && !target.size) throw TypeError('No permitted capability methods');
  return target.size ? target : null;
}
