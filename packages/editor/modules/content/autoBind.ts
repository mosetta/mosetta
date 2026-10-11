// AUTO-BINDING: a provider that takes new blocks under its wing (a node's `autoBind`, switched
// in its settings) links the bindable fields of ITS TYPE of every block that arrives in its reach
// — inserted, pasted — in the very step of the arrival: EditingSession.amendStep folds the links
// into it, and one Ctrl+Z takes the block and its links back together. A text placed on a page
// with i18n set so is in i18n from its first moment, counted among the untranslated at once.
//
// Watched from the session, not wired into each way a block can arrive: whatever step put new
// nodes on the page is the step that gets their links. Each step is looked at once — an undo
// that brings an older insert back to the top of the history is no arrival.
import type { EditingSession, IModuleTreeNodeDoc, IPageAction, IPageDoc } from '@mosetta/content';
import type { RefsEditing } from './refsEditing';

const ARRIVALS = new Set<IPageAction['type']>(['insert', 'paste']);

function idsOf(node: IModuleTreeNodeDoc | IPageDoc, into: Set<string> = new Set()): Set<string> {
  into.add(node.id);
  for (const child of node.children ?? []) idsOf(child, into);
  return into;
}

/** whether some node of the page takes new blocks under its wing — nothing to do on most pages */
function anyKeeper(node: IModuleTreeNodeDoc | IPageDoc): boolean {
  if ((node as { autoBind?: boolean }).autoBind) return true;
  return (node.children ?? []).some(anyKeeper);
}

/** the nodes the last step put on the page: in the page now, not in the page it was before */
function arrivedIn(doc: IPageDoc): string[] {
  const before = doc.history?.[doc.history.length - 1]?.before;
  if (!before) return [];
  const had = idsOf(before);
  return [...idsOf(doc)].filter((id) => !had.has(id));
}

/** starts watching `session`; the returned function stops */
export function watchArrivals(session: EditingSession, refs: RefsEditing): () => void {
  const seen = new WeakSet<IPageAction>();
  const look = (): void => {
    const { doc } = session.snapshot();
    const step = doc?.history?.[doc.history.length - 1]?.action;
    if (!doc || !step || seen.has(step)) return;
    seen.add(step);
    if (!ARRIVALS.has(step.type) || !anyKeeper(doc)) return;
    const arrived = arrivedIn(doc);
    if (!arrived.length) return;
    void (async () => {
      // the providers' adapters and the blocks' declarations are module code: load what the page names
      await refs.loadAll(doc);
      const now = session.snapshot();
      if (!now.doc) return;
      // computed on the page as it is NOW — the author may have typed meanwhile
      const patches = refs.autoBindPatches(now.doc, arrived, now.views);
      session.amendStep(step, patches);
    })();
  };
  // whatever the page already holds is no arrival
  const start = session.snapshot().doc?.history;
  const last = start?.[start.length - 1]?.action;
  if (last) seen.add(last);
  return session.subscribe(look);
}
