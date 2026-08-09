// Tree edits of a draft: where an inserted block actually lands. The slot/index arithmetic is the
// interesting part — children of one slot are scattered through a single array, so "third in
// #footer" is not "third child".
import { describe, expect, it } from 'vitest';
import { EditingSession, insertChildInDoc } from '../../content/src/editing';
import { PAGE_HISTORY_LIMIT } from '../../content/src/model';
import type { IModuleTreeNodeDoc, IPageDoc } from '../../content/src/model';

const node = (id: string, slot?: string): IModuleTreeNodeDoc => ({ id, reference: `_ns_shop_t_component_n_${id}_v_0_0_1`, children: [], ...(slot ? { slot } : {}) });

const page = (children: IModuleTreeNodeDoc[]): IPageDoc => ({ id: 'home', reference: '_ns_shop_t_component_n_main_v_0_0_1', pattern: '/', children });

const idsOf = (doc: IPageDoc) => doc.children.map((c) => `${c.id}${c.slot ? `#${c.slot}` : ''}`);

describe('insertChildInDoc', () => {
  it('without a place: at the very end, as before', () => {
    const doc = page([node('a'), node('b', 'footer')]);
    expect(idsOf(insertChildInDoc(doc, 'home', node('fresh')))).toEqual(['a', 'b#footer', 'fresh']);
  });

  it('into a named slot: the child is STAMPED with that slot', () => {
    const doc = page([node('a')]);
    const inserted = insertChildInDoc(doc, 'home', node('fresh'), { slot: 'footer', index: 0 });
    expect(inserted.children.find((c) => c.id === 'fresh')?.slot).toBe('footer');
  });

  it('the default slot leaves the child unmarked — stored docs stay free of noise', () => {
    const doc = page([node('a')]);
    const inserted = insertChildInDoc(doc, 'home', node('fresh'), { slot: 'default', index: 0 });
    expect('slot' in inserted.children.find((c) => c.id === 'fresh')!).toBe(false);
  });

  it('the index counts within the slot, not within the array', () => {
    // array: a, f1#footer, b, f2#footer. "Second in #footer" means f1 → fresh → f2 in that slot;
    // the array position lands right before the sibling it now precedes
    const doc = page([node('a'), node('f1', 'footer'), node('b'), node('f2', 'footer')]);
    const inserted = insertChildInDoc(doc, 'home', node('fresh'), { slot: 'footer', index: 1 });
    expect(idsOf(inserted)).toEqual(['a', 'f1#footer', 'b', 'fresh#footer', 'f2#footer']);
    expect(inserted.children.filter((c) => c.slot === 'footer').map((c) => c.id),
      'what the slot renders is the order that matters').toEqual(['f1', 'fresh', 'f2']);
  });

  it('past the last child of a slot: right after it, not at the end of everything', () => {
    const doc = page([node('f1', 'footer'), node('a'), node('b')]);
    const inserted = insertChildInDoc(doc, 'home', node('fresh'), { slot: 'footer', index: 1 });
    expect(idsOf(inserted)).toEqual(['f1#footer', 'fresh#footer', 'a', 'b']);
  });

  it('an empty slot: at the end, where a first child would naturally go', () => {
    const doc = page([node('a')]);
    expect(idsOf(insertChildInDoc(doc, 'home', node('fresh'), { slot: 'footer', index: 0 })))
      .toEqual(['a', 'fresh#footer']);
  });

  it('a deeper parent is found; untouched branches keep identity', () => {
    const child = node('a');
    const parent: IModuleTreeNodeDoc = { ...node('card'), children: [child] };
    const doc = page([node('untouched'), parent]);
    const inserted = insertChildInDoc(doc, 'card', node('fresh'), { slot: 'footer', index: 0 });
    const card = inserted.children.find((c) => c.id === 'card')!;
    expect(card.children.map((c) => c.id)).toEqual(['a', 'fresh']);
    expect(inserted.children[0], 'a branch nothing happened in is the same object').toBe(doc.children[0]);
  });
});

describe('EditingSession: the place picked in the preview', () => {
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 2, page([{ ...node('card'), children: [] }]));
    return session;
  };

  it('an insert lands in the picked place and consumes it', () => {
    const session = open();
    session.setInsertionPoint({ parentId: 'card', slot: 'footer', index: 0 });
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', { text: 'hi' });

    const card = session.snapshot().doc!.children[0];
    expect(card.children).toHaveLength(1);
    expect(card.children[0].slot).toBe('footer');
    expect(card.children[0].settings, 'defaultSettings seed rides along').toEqual({ text: 'hi' });
    expect(session.snapshot().selectedNodeId, 'the new node is selected').toBe(card.children[0].id);
    expect(session.snapshot().insertionPoint, 'the index described a tree that no longer exists').toBeNull();
  });

  it('with nothing picked: the end of the selected node, as before', () => {
    const session = open();
    session.selectNode('card');
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', {});
    expect(session.snapshot().doc!.children[0].children).toHaveLength(1);
  });

  it('removing the picked place takes the choice with it', () => {
    const session = open();
    session.setInsertionPoint({ parentId: 'card', slot: 'footer', index: 0 });
    session.removeNode('card');
    expect(session.snapshot().insertionPoint).toBeNull();
  });

  it('a save answers for the document it carried, not for the one on screen now', () => {
    // autosave fires on a lull, but nothing stops the next keystroke from landing while the
    // request is in the air. Clearing the flag for it would put the draft on disk one edit behind
    // AND take away the only signal that says so — no dot, no next save.
    const session = open();
    const sent = session.snapshot().doc!;
    session.updateNodeSettings('card', { title: 'typed while saving' });
    session.markSaved(sent);
    expect(session.snapshot().dirty, 'the draft moved on — it is still unsaved').toBe(true);
    expect(session.snapshot().savedCount, 'the preview still gets its refresh: disk did change').toBe(1);

    session.markSaved(session.snapshot().doc!);
    expect(session.snapshot().dirty, 'and the save that carried the latest doc settles it').toBe(false);
  });

  it('removing something else leaves the choice alone', () => {
    const session = new EditingSession();
    session.openPage('home', 2, page([node('card'), node('other')]));
    session.setInsertionPoint({ parentId: 'card', slot: 'footer', index: 0 });
    session.removeNode('other');
    expect(session.snapshot().insertionPoint?.parentId).toBe('card');
  });
});

describe('EditingSession: the draft carries its own history', () => {
  // every tree mutation goes through ONE channel, and that channel records what was done plus the
  // page as it was before — the substrate copy/paste and undo/redo will manipulate (EDITOR-UNDO-1)
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 2, page([node('card')]));
    return session;
  };

  it('a mutation appends {action, before}: what was done, to the tree that no longer is', () => {
    const session = open();
    const before = session.snapshot().doc!;
    session.updateNodeSettings('card', { title: 'hi' });

    const history = session.snapshot().doc!.history!;
    expect(history).toHaveLength(1);
    expect(history[0].action).toEqual({ type: 'settings', nodeId: 'card' });
    expect(history[0].before.children, 'the snapshot is the page as it stood').toEqual(before.children);
  });

  it('every mutator speaks through the channel — each kind leaves its own record', () => {
    const session = open();
    session.selectNode('card');
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', {});
    const inserted = session.snapshot().selectedNodeId!;
    session.setNodeSsr('card', false);
    session.removeNode(inserted);

    expect(session.snapshot().doc!.history!.map((h) => h.action.type)).toEqual(['insert', 'ssr', 'remove']);
    expect(session.snapshot().doc!.history![0].action.reference, 'an insert names what went in')
      .toBe('_ns_shop_t_component_n_text_v_0_0_1');
  });

  it('snapshots never nest: a recorded page carries no history of its own', () => {
    const session = open();
    session.updateNodeSettings('card', { a: 1 });
    session.updateNodeSettings('card', { b: 2 });
    const history = session.snapshot().doc!.history!;
    expect(history).toHaveLength(2);
    expect('history' in history[1].before, 'or the JSON would grow without bound').toBe(false);
  });

  it(`the buffer holds ${PAGE_HISTORY_LIMIT} steps — the oldest falls off`, () => {
    const session = open();
    for (let i = 0; i < PAGE_HISTORY_LIMIT + 5; i += 1) session.updateNodeSettings('card', { step: i });
    const history = session.snapshot().doc!.history!;
    expect(history).toHaveLength(PAGE_HISTORY_LIMIT);
    expect(history[history.length - 1].before.children[0].settings, 'the newest step is the last edit before this one')
      .toEqual({ step: PAGE_HISTORY_LIMIT + 3 });
    expect(history[0].before.children[0].settings, 'five steps have fallen off the front')
      .toEqual({ step: 4 });
  });

  it('selection and inspection are not edits — nothing is recorded', () => {
    const session = open();
    session.selectNode('card');
    session.setInspecting(false);
    session.setInsertionPoint(null);
    expect(session.snapshot().doc!.history).toBeUndefined();
  });
});

describe('EditingSession: the Ctrl mode picks per element, and the modes exclude each other', () => {
  // multi-selection (the substrate of copy/paste): a FLAT set of picked node ids. A Ctrl-click
  // moves an element in or out TOGETHER with its subtree and touches nothing else — a parent
  // stays picked when a child is excluded ("the card without this text" is expressible). Blue
  // selection / yellow mode / insertion point are exclusive BY THE SESSION.
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 2, page([
      { ...node('card'), children: [node('inner'), node('second')] },
      node('other'),
    ]));
    return session;
  };
  const picked = (session: EditingSession) => [...session.snapshot().multiSelectedIds].sort();

  it('the owner\'s example: a blue selection turns yellow under Ctrl', () => {
    const session = open();
    session.selectNode('card');
    expect(session.snapshot().selectedNodeId, 'blue frame first').toBe('card');
    session.toggleMultiSelect('card');
    expect(session.snapshot().selectedNodeId, 'the blue mode dissolved').toBeNull();
    expect(picked(session), 'the element AND its subtree are picked').toEqual(['card', 'inner', 'second']);
  });

  it('unpicking a CHILD leaves the parent picked — the hole is the point', () => {
    // the bug this pins: excluding a text from a picked card used to take the card with it
    const session = open();
    session.toggleMultiSelect('card');
    session.toggleMultiSelect('inner');
    expect(picked(session), 'only the clicked subtree left').toEqual(['card', 'second']);
  });

  it('a second Ctrl-click on the same element releases it with its subtree', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.toggleMultiSelect('card');
    expect(picked(session)).toEqual([]);
  });

  it('picking a parent over an already-picked child holds each element once', () => {
    const session = open();
    session.toggleMultiSelect('inner');
    session.toggleMultiSelect('card');
    expect(picked(session), 'a flat set — no doubles').toEqual(['card', 'inner', 'second']);
  });

  it('the ordinary selection and the insertion point each dissolve the yellow mode', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.selectNode('other');
    expect(picked(session), 'a plain click is the blue mode').toEqual([]);

    session.toggleMultiSelect('card');
    session.setInsertionPoint({ parentId: 'other', slot: 'default', index: 0 });
    expect(picked(session), 'naming a place is the third mode').toEqual([]);
    expect(session.snapshot().insertionPoint?.parentId).toBe('other');
  });

  it('…and the yellow mode dissolves them back', () => {
    const session = open();
    session.setInsertionPoint({ parentId: 'other', slot: 'default', index: 0 });
    session.toggleMultiSelect('card');
    expect(session.snapshot().insertionPoint, 'the pending place is gone').toBeNull();
    expect(session.snapshot().selectedNodeId).toBeNull();
  });

  it('an edit that removes picked nodes takes them out of the selection', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.removeNode('card');
    expect(picked(session)).toEqual([]);
  });

  it('a slot is a door: its toggle picks ALL its children, and releases them all', () => {
    const session = open();
    session.toggleMultiSelectSlot('card', 'default');
    expect(picked(session), 'both default children joined, subtrees included').toEqual(['inner', 'second']);
    session.toggleMultiSelectSlot('card', 'default');
    expect(picked(session), 'all in → all out').toEqual([]);
  });

  it('a slot toggle with a partial pick completes it instead of releasing', () => {
    const session = open();
    session.toggleMultiSelect('inner');
    session.toggleMultiSelectSlot('card', 'default');
    expect(picked(session), 'any child missing → the rest join').toEqual(['inner', 'second']);
  });

  it('an unchanged declared-slots report wakes nobody — geometry arrives every measurement', () => {
    const session = open();
    let wakes = 0;
    session.subscribe(() => {
      wakes += 1; 
    });
    session.setDeclaredSlots([{ parentId: 'card', slot: 'extra' }]);
    session.setDeclaredSlots([{ parentId: 'card', slot: 'extra' }]);
    expect(wakes, 'the second, identical report was dropped').toBe(1);
    expect(session.snapshot().declaredSlots).toEqual([{ parentId: 'card', slot: 'extra' }]);
  });

  it('a slot can BE the selection — exclusive with every other mode, both ways', () => {
    const session = open();
    session.selectNode('card');
    session.selectSlot('card', 'default');
    expect(session.snapshot().selectedSlot).toEqual({ parentId: 'card', slot: 'default' });
    expect(session.snapshot().selectedNodeId, 'the node selection dissolved').toBeNull();
    session.selectNode('other');
    expect(session.snapshot().selectedSlot, 'and the slot dissolves back').toBeNull();
    session.selectSlot('card', 'default');
    session.toggleMultiSelect('other');
    expect(session.snapshot().selectedSlot, 'the yellow mode dissolves it too').toBeNull();
  });
});

describe('EditingSession: copy takes the picked forest, paste is one step', () => {
  // copy/paste over the flat selection: a picked node keeps only its picked children (holes stay
  // holes), a picked node under an unpicked parent starts its own top-level block. Paste arrives
  // renumbered, lands like an insert, and is ONE action — one Ctrl+Z takes all of it back.
  const deepPage = () => page([
    {
      ...node('card'),
      children: [{ ...node('mid'), children: [node('leaf')] }, node('second', 'footer')],
    },
    node('other'),
  ]);
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 2, deepPage());
    return session;
  };

  function findIn(session: EditingSession, id: string): IModuleTreeNodeDoc {
    const walk = (n: IModuleTreeNodeDoc): IModuleTreeNodeDoc | null => (n.id === id
      ? n
      : (n.children ?? []).reduce<IModuleTreeNodeDoc | null>((hit, c) => hit ?? walk(c), null));
    return walk(session.snapshot().doc!)!;
  }

  it('a blue selection copies the branch whole; the page root copies nothing', () => {
    const session = open();
    session.selectNode('card');
    const blocks = session.copySelection();
    expect(blocks).toHaveLength(1);
    expect(blocks[0].children.map((c) => c.id), 'children came along').toEqual(['mid', 'second']);
    session.selectNode('home');
    expect(session.copySelection(), 'the root is a page, not a block').toEqual([]);
  });

  it('holes stay holes: an unpicked child is absent from the copied block', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.toggleMultiSelect('mid');
    const blocks = session.copySelection();
    expect(blocks).toHaveLength(1);
    expect(blocks[0].id).toBe('card');
    expect(blocks[0].children.map((c) => c.id), 'the card came without mid').toEqual(['second']);
  });

  it('a picked node under an unpicked parent becomes its own top-level block', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.toggleMultiSelect('mid');
    session.toggleMultiSelect('leaf');
    const blocks = session.copySelection();
    expect(blocks.map((b) => b.id), 'two regions, document order').toEqual(['card', 'leaf']);
    expect(blocks[0].children.map((c) => c.id)).toEqual(['second']);
  });

  it('paste lands NEXT TO the selection and keeps the structure, renumbered', () => {
    // whether a block can host children only the PREVIEW knows — so with a plain selection the
    // paste never goes inside it, it goes right after it, in its own slot (the owner's bug:
    // a Text pasted onto a selected Image became the image's child)
    const session = open();
    session.selectNode('card');
    const blocks = session.copySelection();
    session.selectNode('other');
    session.pasteNodes(blocks);

    const root = session.snapshot().doc!;
    expect(root.children.map((c) => c.id.replace(/^node-\d+$/, 'fresh')),
      'the copy is OTHER\'s sibling, right after it — not its child').toEqual(['card', 'other', 'fresh']);
    const copy = root.children[2];
    expect(findIn(session, 'other').children, 'the selected leaf stayed a leaf').toHaveLength(0);
    expect(copy.reference, 'same module').toBe(blocks[0].reference);
    expect(copy.children.map((c) => c.reference), 'the levels survived')
      .toEqual(blocks[0].children.map((c) => c.reference));
    expect(copy.children[1].slot, 'a nested child keeps its slot — its parent came along').toBe('footer');
    expect(session.snapshot().selectedNodeId, 'the first pasted block is selected').toBe(copy.id);
  });

  it('pasting next to a slotted selection joins its slot', () => {
    const session = open();
    session.selectNode('leaf');
    const blocks = session.copySelection();
    session.selectNode('second'); // sits in card#footer
    session.pasteNodes(blocks);
    const card = findIn(session, 'card');
    expect(card.children.map((c) => c.slot ?? 'default'), 'the copy joined the footer, after second')
      .toEqual(['default', 'footer', 'footer']);
  });

  it('a top-level block sheds the slot it was copied out of', () => {
    const session = open();
    session.toggleMultiSelect('second'); // sits in card#footer
    const blocks = session.copySelection();
    session.selectNode('other');
    session.pasteNodes(blocks);
    const pasted = session.snapshot().doc!.children[2]; // other's sibling at the root
    expect('slot' in pasted, 'the old parent\'s slot means nothing here').toBe(false);
  });

  it('a selected slot: copy takes its children, cut empties it but keeps it selected, paste lands inside', () => {
    // the slot row is selectable exactly so this loop works: select #footer → cut → paste back
    const session = open();
    session.selectSlot('card', 'footer');
    const blocks = session.copySelection();
    expect(blocks.map((b) => b.id), 'the copy is the slot\'s children').toEqual(['second']);

    session.removeSelection();
    expect(findIn(session, 'card').children.map((c) => c.id), 'the slot emptied, the node stayed').toEqual(['mid']);
    expect(session.snapshot().selectedSlot, 'the slot survives its own cut — the paste needs it')
      .toEqual({ parentId: 'card', slot: 'footer' });

    session.pasteNodes(blocks);
    const card = findIn(session, 'card');
    expect(card.children.map((c) => c.slot ?? 'default'), 'the paste landed INSIDE the slot')
      .toEqual(['default', 'footer']);
    expect(session.snapshot().selectedSlot, 'and dissolved into the pasted blue').toBeNull();
    expect(session.snapshot().selectedNodeId).toBe(card.children[1].id);
  });

  it('a paste in the yellow mode follows the LAST picked region — into its slot, after it', () => {
    // picking a slot's children (the slot row is a door) and pasting therefore lands INTO that
    // very slot, right after them — and the paste dissolves the yellow mode into blue
    const session = open();
    session.selectNode('leaf');
    const blocks = session.copySelection();
    session.toggleMultiSelectSlot('card', 'footer'); // picks second (card#footer)
    session.pasteNodes(blocks);
    const card = findIn(session, 'card');
    expect(card.children.map((c) => c.slot ?? 'default'), 'the copy joined the footer after second')
      .toEqual(['default', 'footer', 'footer']);
    expect(session.snapshot().multiSelectedIds, 'the yellow mode dissolved into the pasted blue').toEqual([]);
    expect(session.snapshot().selectedNodeId).toBe(card.children[2].id);
  });

  it('a paste into a picked place lands there, and the place is consumed', () => {
    const session = open();
    session.selectNode('leaf');
    const blocks = session.copySelection();
    session.setInsertionPoint({ parentId: 'other', slot: 'aside', index: 0 });
    session.pasteNodes(blocks);
    const pasted = findIn(session, 'other').children[0];
    expect(pasted.slot, 'stamped with the picked slot').toBe('aside');
    expect(session.snapshot().insertionPoint).toBeNull();
  });

  it('a cut removes the picked region WHOLE — an unpicked child has nowhere to stay', () => {
    // the clipboard copy still carries only what was picked (the hole stays a hole); the PAGE
    // loses the region entire: cutting a parent without one child cannot leave that child hanging
    const session = open();
    session.toggleMultiSelect('card');
    session.toggleMultiSelect('mid'); // the hole: mid (and leaf under it) unpicked
    const blocks = session.copySelection();
    expect(blocks[0].children.map((c) => c.id), 'the copy has the hole').toEqual(['second']);

    session.removeSelection();
    const root = session.snapshot().doc!;
    expect(root.children.map((c) => c.id), 'the card left whole, mid and leaf with it').toEqual(['other']);
    expect(root.history!.at(-1)!.action.type).toBe('cut');
    session.undo();
    expect(session.snapshot().doc!.children.map((c) => c.id), 'one undo brings it all back')
      .toEqual(['card', 'other']);
  });

  it('a blue cut removes the branch and hands the selection to the root', () => {
    const session = open();
    session.selectNode('second');
    session.removeSelection();
    expect(findIn(session, 'card').children.map((c) => c.id)).toEqual(['mid']);
    expect(session.snapshot().selectedNodeId, 'the cut node cannot stay selected').toBe('home');
  });

  it('the root cannot be cut', () => {
    const session = open();
    session.selectNode('home');
    session.removeSelection();
    expect(session.snapshot().doc!.children, 'nothing happened').toHaveLength(2);
  });

  it('the whole paste is ONE step: a single undo takes every pasted block back', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.toggleMultiSelect('mid');
    session.toggleMultiSelect('leaf');
    const blocks = session.copySelection(); // two top-level blocks
    session.selectNode('other');
    session.pasteNodes(blocks);
    expect(session.snapshot().doc!.children, 'both blocks landed after other').toHaveLength(4);
    expect(session.snapshot().doc!.history!.at(-1)!.action.type).toBe('paste');
    session.undo();
    expect(session.snapshot().doc!.children, 'and both left together').toHaveLength(2);
  });
});

describe('EditingSession: undo/redo move steps between the stacks', () => {
  // undo and redo RECORD nothing: they shuffle entries between history and the redo list — both
  // inside the document, so both directions survive a reload together
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 2, page([node('card')]));
    return session;
  };

  it('undo restores the before-snapshot and parks the step on the redo list', () => {
    const session = open();
    session.updateNodeSettings('card', { title: 'typed' });
    const edited = session.snapshot().doc!;
    session.undo();

    const doc = session.snapshot().doc!;
    expect(doc.children[0].settings, 'the edit is gone from the tree').toBeUndefined();
    expect(doc.history, 'the step left the history').toBeUndefined();
    expect(doc.redo).toHaveLength(1);
    expect(doc.redo![0].action).toEqual({ type: 'settings', nodeId: 'card' });
    expect(doc.redo![0].after.children, 'the redo entry holds the page as it was AFTER the edit')
      .toEqual(edited.children);
    expect(session.snapshot().dirty, 'an undo is a change like any other — the autosave follows').toBe(true);
  });

  it('redo is the mirror: the step returns to the history, the page steps forward', () => {
    const session = open();
    session.updateNodeSettings('card', { title: 'typed' });
    const edited = session.snapshot().doc!;
    session.undo();
    session.redo();

    const doc = session.snapshot().doc!;
    expect(doc.children).toEqual(edited.children);
    expect(doc.history).toHaveLength(1);
    expect(doc.redo, 'the redo list is spent').toBeUndefined();
  });

  it('a fresh edit is the fork: the undone future becomes unreachable', () => {
    const session = open();
    session.updateNodeSettings('card', { title: 'first' });
    session.undo();
    session.updateNodeSettings('card', { title: 'another way' });
    expect(session.snapshot().doc!.redo, 'the redo list is cleared by the new edit').toBeUndefined();
  });

  it('undoing an insert takes the selection with it — back to the root, not to a ghost', () => {
    const session = open();
    session.selectNode('card');
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', {});
    expect(session.snapshot().selectedNodeId, 'the insert selected the new node').not.toBe('home');
    session.undo();
    expect(session.snapshot().selectedNodeId, 'its node is gone — the root takes the selection').toBe('home');
  });

  it('with nothing to undo or redo, both are no-ops', () => {
    const session = open();
    const doc = session.snapshot().doc!;
    session.undo();
    session.redo();
    expect(session.snapshot().doc, 'the document did not even change identity').toBe(doc);
  });

  it('a full round trip returns the very page: N edits, N undos, N redos', () => {
    const session = open();
    session.selectNode('card');
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', { text: 'hi' });
    session.updateNodeSettings('card', { title: 'typed' });
    session.setNodeSsr('card', false);
    const edited = session.snapshot().doc!;

    session.undo();
    session.undo();
    session.undo();
    expect(session.snapshot().doc!.children, 'all the way back to the opened page').toEqual([node('card')]);
    session.redo();
    session.redo();
    session.redo();
    expect(session.snapshot().doc).toEqual(edited);
  });
});
