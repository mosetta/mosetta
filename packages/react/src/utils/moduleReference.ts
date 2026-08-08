// The canonical reference encoding, in one place: the parser (a full id string → its parts) and
// the composer (parts → the css scope class, which IS the full id). Mirrors cli/runtime/naming —
// the react binding only ever needs these two directions.
import type { IModuleReference } from '@distrojs/core';

enum EModuleNameTokens {
  NAMESPACE = '_ns_',
  MODULE_TYPE = '_t_',
  MODULE_NAME = '_n_',
  MODULE_VERSION = '_v_',
}

enum EModuleNameRegexTokens {
  MODULE_NAME = 'moduleName',
  MODULE_TYPE = 'moduleType',
  MODULE_VERSION = 'version',
  MODULE_NAMESPACE = 'moduleNamespace',
}

const MODULE_NAME_REGEX = new RegExp([
  '^',
  `${EModuleNameTokens.NAMESPACE}(?<${EModuleNameRegexTokens.MODULE_NAMESPACE}>.+)`,
  `${EModuleNameTokens.MODULE_TYPE}(?<${EModuleNameRegexTokens.MODULE_TYPE}>.+)`,
  `${EModuleNameTokens.MODULE_NAME}(?<${EModuleNameRegexTokens.MODULE_NAME}>.+)`,
  `${EModuleNameTokens.MODULE_VERSION}(?<${EModuleNameRegexTokens.MODULE_VERSION}>.+)`,
  '$',
].join(''));

export function parseReference(reference: string): IModuleReference {
  const tokens = MODULE_NAME_REGEX.exec(reference)?.groups;

  if (!tokens) {
    throw new Error(`Invalid module reference: ${reference}`);
  }

  return {
    namespace: tokens[EModuleNameRegexTokens.MODULE_NAMESPACE],
    name: tokens[EModuleNameRegexTokens.MODULE_NAME],
    version: tokens[EModuleNameRegexTokens.MODULE_VERSION],
    type: tokens[EModuleNameRegexTokens.MODULE_TYPE],
  };
}

/**
 * The class a module's own css is scoped by — the one the renderer's scope host carries.
 *
 * Needed by any module that renders part of itself OUTSIDE its own subtree: a portal (an overlay,
 * a popover, anything that must escape a scrolling panel) lands somewhere else in the document,
 * where `.<reference> .thing` no longer matches and the markup arrives with no styles at all.
 * Wrap what the portal renders in an element carrying this, and the module's css applies again.
 */
export function moduleScopeClass({ namespace, name, type, version }: IModuleReference): string {
  return [
    EModuleNameTokens.NAMESPACE, namespace,
    EModuleNameTokens.MODULE_TYPE, type,
    EModuleNameTokens.MODULE_NAME, name,
    EModuleNameTokens.MODULE_VERSION, version,
  ].join('');
}
