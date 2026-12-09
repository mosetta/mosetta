// Public Workspace contract, state interfaces, and DI token consumed across workbench tiles.
import { SingleDiToken } from '@mosetta/di';
import type { TContentKind } from '@mosetta/content';
import type { IEditorAddress, IOpenDoc, IToolAddress } from './workbenchAddress';

export interface IWorkspaceTab {
  readonly id: string;
  readonly doc: IOpenDoc;
  readonly label: string;
  readonly title: string;
  readonly loading: boolean;
}

export interface IWorkspaceState {
  readonly tabs: readonly IWorkspaceTab[];
  readonly front: string | null;
  readonly treeShown: boolean;
  readonly treeWidth: number;
  readonly picker: TContentKind | null;
}

export abstract class Workspace {
  abstract readonly base: string;

  abstract readonly snapshot: () => IWorkspaceState;

  abstract readonly subscribe: (listener: () => void) => () => void;

  abstract go(view: 'home' | TContentKind): void;

  abstract open(doc: IOpenDoc): void;

  abstract activate(tabId: string): void;

  abstract close(tabId: string): void;

  abstract setTreeShown(shown: boolean): void;

  abstract setTreeWidth(width: number): void;

  abstract togglePicker(kind: TContentKind): void;

  abstract closePicker(): void;

  abstract onDidActivate(tabId: string, listener: () => void): () => void;

  abstract toolOf(tabId: string): IToolAddress | null;

  abstract setTool(tabId: string, tool: IToolAddress | null): void;

  abstract focusFront(): void;

  abstract forget(doc: Pick<IOpenDoc, 'kind' | 'page'>, tell?: boolean): void;

  abstract locate(address: IEditorAddress): void;
}

export const WORKSPACE_TOKEN = new SingleDiToken<Workspace>('@mosetta/editor/workspace');
