// Canonical module-name encoding: _ns_<namespace>_t_<type>_n_<name>_v_<version>
// Pure naming primitives live in @distrojs/runtime (browser-safe, shared with the runtime resolver).
import { normalizeVersion } from '@distrojs/runtime/naming';

export { normalizeVersion, dependencyFullId } from '@distrojs/runtime/naming';

export const NAME_TOKENS = { ns: '_ns_', t: '_t_', n: '_n_', v: '_v_' };

export function fullModuleName({ namespace, type, name, version }) {
  return `${NAME_TOKENS.ns}${namespace}${NAME_TOKENS.t}${type}${NAME_TOKENS.n}${name}${NAME_TOKENS.v}${normalizeVersion(version)}`;
}
