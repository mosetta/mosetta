import { IModuleTreeNode } from './commonModels';

export interface IPage extends IModuleTreeNode {
  readonly pattern: string;
  readonly fallback: string;
}

export interface IWithPage {
  readonly page: IPage;
}
