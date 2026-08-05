import { IModuleTreeNode } from './commonModels';

export interface IPage extends IModuleTreeNode {
  readonly pattern: string;
  /**
   * Module rendered in place of a branch that failed. Optional because a page document may simply
   * not name one — every reader already guards, and the boot envelope has always been typed that
   * way (the manager used to take it through a cast).
   */
  readonly fallback?: string;
}

export interface IWithPage {
  readonly page: IPage;
}
