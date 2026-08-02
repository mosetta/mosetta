export interface IWithVersion {
  readonly version: string;
}

export interface IWithId {
  readonly id: string;
}

export interface IWithModuleName {
  readonly name: string;
}

export interface IWithNamespace {
  readonly namespace: string;
}
export interface IWithType {
  readonly type: string;
}

export interface IModuleReference extends IWithModuleName, IWithVersion, IWithNamespace, IWithType {
}

export interface IWithModuleReference {
  readonly reference: IModuleReference;
}

export interface IModuleTreeNode extends IWithId {
  readonly reference: string;
  readonly children: IModuleTreeNode[];
  readonly slot?: string;
  /**
   * Node settings: seeded from defaultSettings() at
   * insertion in the editor, complete-and-valid by the time they reach prod — the runtime never
   * merges or validates. On a PAGE root the `versions` key is reserved for version resolution config.
   */
  readonly settings?: Record<string, unknown>;
}

export interface IWithModuleTreeNode {
  readonly moduleTreeNode: IModuleTreeNode;
}

