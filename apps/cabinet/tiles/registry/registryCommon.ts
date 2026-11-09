// What the registry's server module (`registry.server.ts`) and whoever calls it share: the action
// that fills the registry database once from an export of its former home.
import { ServerActionToken } from '@mosetta/server-action/core';

/** one step of the schema, by name — applied once, in order */
export interface IMigrationStep {
  readonly name: string;
  readonly sql: string;
}

export interface IImportRegistryInput {
  readonly migrations: readonly IMigrationStep[];
  /** the rows as the export wrote them: one INSERT a statement, nothing else — all land, or none */
  readonly statements: readonly string[];
}

export interface IImportRegistryAnswer {
  /** the schema's steps applied this time */
  readonly applied: readonly string[];
  /** rows the statements wrote */
  readonly rows: number;
}

export const importRegistryToken = new ServerActionToken<IImportRegistryInput, IImportRegistryAnswer>({ actionName: 'importRegistry', serverModuleName: 'registry' });
