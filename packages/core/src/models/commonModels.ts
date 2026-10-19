export interface IWithVersion {
  readonly version: string;
}

export interface IWithId {
  readonly id: string;
}

export interface IWithTileName {
  readonly name: string;
}

export interface IWithNamespace {
  readonly namespace: string;
}
export interface IWithType {
  readonly type: string;
}

export interface ITileReference extends IWithTileName, IWithVersion, IWithNamespace, IWithType {
}

export interface IWithTileReference {
  readonly reference: ITileReference;
}

export interface IBlueprintNode extends IWithId {
  readonly reference: string;
  readonly children: IBlueprintNode[];
  readonly slot?: string;
  /**
   * Node settings: seeded from defaultSettings() at
   * insertion in the editor, complete-and-valid by the time they reach prod — the runtime never
   * merges or validates. On a PAGE root the `versions` key is reserved for version resolution config.
   */
  readonly settings?: Record<string, unknown>;
}

export interface IWithBlueprintNode {
  readonly moduleTreeNode: IBlueprintNode;
}

