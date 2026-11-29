export {
  PageEditError,
  PageOutline,
  referenceParts,
  outlineOf,
  nodesOf,
  branchOf,
  countBlocks,
} from './pageOutline';
export type { IResolvedRef, IPageNode } from './pageOutline';

export {
  PageEditEngine,
  newBlocks,
  fieldsOf,
  applyEdits,
  replacedPage,
} from './pageEditOps';
export type { TEditOp, IEditResult } from './pageEditOps';
