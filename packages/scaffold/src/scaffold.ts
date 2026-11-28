export {
  ScaffoldConflictError,
  ScaffoldError,
  ScaffoldPathError,
  ScaffoldValidationError,
} from './errors';

export {
  BRAND_NAME_RE,
  formatTileReference,
  normalizeVersion,
  RELEASE_VERSION_RE,
  ScaffoldNames,
  TILE_NAME_RE,
  toKebabCase,
  toPascalCase,
  validateBrandName,
  validateTileName,
} from './validation';
export type {
  ITileReferenceParts,
  TTileFacetType,
  TTileReferenceArgs,
  TValidateBrandNameResult,
  TValidateTileNameResult,
} from './validation';

export {
  scaffoldTile,
  TileScaffold,
} from './tile';
export type { IScaffoldTileOptions } from './tile';

export {
  editorVersionFromCatalog,
  scaffoldWorkbench,
  workbenchPageDocument,
  workbenchPageMeta,
  WorkbenchScaffold,
} from './workbench';
export type { IScaffoldWorkbenchOptions } from './workbench';

export {
  generatePaletteId,
  PROJECT_TEMPLATES,
  ProjectScaffold,
  scaffoldProject,
} from './project';
export type {
  IScaffoldProjectOptions,
  TProjectTemplate,
} from './project';

export {
  buildCiTokenUrl,
  CI_PROVIDERS,
  CiScaffold,
  scaffoldCi,
} from './ci';
export type {
  ICiTokenUrlOptions,
  IScaffoldCiOptions,
  IScaffoldCiResult,
  TCiProvider,
} from './ci';

export {
  ScaffoldWriter,
  writeScaffoldFiles,
} from './writer';
export type {
  IScaffoldFileSystem,
  IWriteScaffoldOptions,
  IWriteScaffoldResult,
} from './writer';
