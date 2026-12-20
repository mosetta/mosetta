// Compatibility for the original loader option. New hosts supply their own
// explicit method lists. No binding name or class is discovered in a guest.
const legacy = {
  Store: ['get', 'list', 'put', 'conditionalGet', 'delete'],
  Database: ['query', 'batch', 'migrate'],
  Secrets: ['get'],
  Outbound: ['fetch'],
  Telemetry: ['emit'],
};

export function legacyBindingMethods(bindingType) {
  return (key) => {
    const type = bindingType(key);
    if (type == null) return null;
    if (!Object.hasOwn(legacy, type)) throw TypeError('Unknown capability type');
    return legacy[type];
  };
}
