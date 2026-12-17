// Public Author SDK surface for `@mosetta/core`.
// Internal host parsers, naming/catalog helpers, ErrorGate, styler/theme runtime helpers,
// and route pattern matchers live in `@mosetta/core/internal`, `@mosetta/core/naming`, and
// `@mosetta/core/catalog`.

export { AppError } from './errors/appError';
export type { IAppErrorOptions, TAppErrorExposure } from './errors/appError';
export { Errors } from './errors/errors';
export type { IBlueprintNode, ITileReference } from './models/commonModels';
export type { IExtensionSlotTarget, IVariantSlotSwitch } from './models/extensions';
export type { IBlueprint, IRouteMatch } from './models/pageModels';
export type { IAddressing, ILanguageSet } from './languages';
export type {
  IStyleVariable,
  TPartStyles,
  TStyleDeclarations,
  TStyles,
  TStyleState,
} from './styler';
