// Tree edits of a draft: where an inserted block actually lands. The slot/index arithmetic is the
// interesting part — children of one slot are scattered through a single array, so "third in
// #footer" is not "third child".
import { describe, expect, it } from 'vitest';
import { EditingSession, EditingSessionHub, PageTreeOps } from '../src/editing';
import { PAGE_HISTORY_LIMIT } from '../src/model';
import type { IBlueprintNodeDoc, IPageDoc } from '../src/model';

const node = (id: string, slot?: string): IBlueprintNodeDoc => ({ id, reference: `_ns_shop_t_component_n_${id}_v_0_0_1`, children: [], ...(slot ? { slot } : {}) });

const page = (children: IBlueprintNodeDoc[]): IPageDoc => ({ id: 'home', reference: '_ns_shop_t_component_n_main_v_0_0_1', pattern: '/', children });

const idsOf = (doc: IPageDoc) => doc.children.map((c) => `${c.id}${c.slot ? `#${c.slot}` : ''}`);

describe('PageTreeOps.insertChild', () => {
  it('without a place: at the very end, as before', () => {
    const doc = page([node('a'), node('b', 'footer')]);
    expect(idsOf(PageTreeOps.insertChild(doc, 'home', { child: node('fresh') }))).toEqual(['a', 'b#footer', 'fresh']);
  });

  it('into a named slot: the child is STAMPED with that slot', () => {
    const doc = page([node('a')]);
    const inserted = PageTreeOps.insertChild(doc, 'home', { child: node('fresh'), at: { slot: 'footer', index: 0 } });
    expect(inserted.children.find((c) => c.id === 'fresh')?.slot).toBe('footer');
  });

  it('the default slot leaves the child unmarked — stored docs stay free of noise', () => {
    const doc = page([node('a')]);
    const inserted = PageTreeOps.insertChild(doc, 'home', { child: node('fresh'), at: { slot: 'default', index: 0 } });
    expect('slot' in inserted.children.find((c) => c.id === 'fresh')!).toBe(false);
  });

  it('the index counts within the slot, not within the array', () => {
    // array: a, f1#footer, b, f2#footer. "Second in #footer" means f1 → fresh → f2 in that slot;
    // the array position lands right before the sibling it now precedes
    const doc = page([node('a'), node('f1', 'footer'), node('b'), node('f2', 'footer')]);
    const inserted = PageTreeOps.insertChild(doc, 'home', { child: node('fresh'), at: { slot: 'footer', index: 1 } });
    expect(idsOf(inserted)).toEqual(['a', 'f1#footer', 'b', 'fresh#footer', 'f2#footer']);
    expect(inserted.children.filter((c) => c.slot === 'footer').map((c) => c.id),
      'what the slot renders is the order that matters').toEqual(['f1', 'fresh', 'f2']);
  });

  it('past the last child of a slot: right after it, not at the end of everything', () => {
    const doc = page([node('f1', 'footer'), node('a'), node('b')]);
    const inserted = PageTreeOps.insertChild(doc, 'home', { child: node('fresh'), at: { slot: 'footer', index: 1 } });
    expect(idsOf(inserted)).toEqual(['f1#footer', 'fresh#footer', 'a', 'b']);
  });

  it('an empty slot: at the end, where a first child would naturally go', () => {
    const doc = page([node('a')]);
    expect(idsOf(PageTreeOps.insertChild(doc, 'home', { child: node('fresh'), at: { slot: 'footer', index: 0 } })))
      .toEqual(['a', 'fresh#footer']);
  });

  it('a deeper parent is found; untouched branches keep identity', () => {
    const child = node('a');
    const parent: IBlueprintNodeDoc = { ...node('card'), children: [child] };
    const doc = page([node('untouched'), parent]);
    const inserted = PageTreeOps.insertChild(doc, 'card', { child: node('fresh'), at: { slot: 'footer', index: 0 } });
    const card = inserted.children.find((c) => c.id === 'card')!;
    expect(card.children.map((c) => c.id)).toEqual(['a', 'fresh']);
    expect(inserted.children[0], 'a branch nothing happened in is the same object').toBe(doc.children[0]);
  });
});

describe('EditingSession: the place picked in the preview', () => {
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([{ ...node('card'), children: [] }]));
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
    session.markSaved(sent, 2);
    expect(session.snapshot().dirty, 'the draft moved on — it is still unsaved').toBe(true);
    expect(session.snapshot().savedCount, 'the preview still gets its refresh: disk did change').toBe(1);
    expect(session.snapshot().seq, 'the write chain advanced to what actually landed').toBe(2);

    session.markSaved(session.snapshot().doc!, 3);
    expect(session.snapshot().dirty, 'and the save that carried the latest doc settles it').toBe(false);
  });

  it('removing something else leaves the choice alone', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([node('card'), node('other')]));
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
    session.openPage('home', 'draft-abcdef', page([node('card')]));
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
    session.openPage('home', 'draft-abcdef', page([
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
    session.openPage('home', 'draft-abcdef', deepPage());
    return session;
  };

  function findIn(session: EditingSession, id: string): IBlueprintNodeDoc {
    const walk = (n: IBlueprintNodeDoc): IBlueprintNodeDoc | null => (n.id === id
      ? n
      : (n.children ?? []).reduce<IBlueprintNodeDoc | null>((hit, c) => hit ?? walk(c), null));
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
    session.openPage('home', 'draft-abcdef', page([node('card')]));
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

describe('EditingSession: stability sweep — the edges the widgets can reach', () => {
  // everything here lives in the DI-shared session, zero react — which is exactly why every edge
  // is cheap to pin: no browser, no preview, just the state machine
  const deepPage = () => page([
    {
      ...node('card'),
      children: [{ ...node('mid'), children: [node('leaf')] }, node('second', 'footer')],
    },
    node('other'),
  ]);
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', deepPage());
    return session;
  };

  function findIn(session: EditingSession, id: string): IBlueprintNodeDoc {
    const walk = (n: IBlueprintNodeDoc): IBlueprintNodeDoc | null => (n.id === id
      ? n
      : (n.children ?? []).reduce<IBlueprintNodeDoc | null>((hit, c) => hit ?? walk(c), null));
    return walk(session.snapshot().doc!)!;
  }

  it('gestures on ids the document does not know are no-ops', () => {
    const session = open();
    const before = session.snapshot();
    session.toggleMultiSelect('ghost');
    session.selectSlot('ghost', 'default');
    session.toggleMultiSelectSlot('ghost', 'default');
    session.toggleMultiSelectSlot('card', 'ghost-slot');
    expect(session.snapshot(), 'state identity untouched — nobody was woken').toBe(before);
  });

  it('every gesture is a no-op without an open document', () => {
    const session = new EditingSession();
    session.toggleMultiSelect('card');
    session.selectSlot('card', 'default');
    session.pasteNodes([node('x')]);
    session.removeSelection();
    session.undo();
    session.redo();
    expect(session.snapshot().doc).toBeNull();
    expect(session.snapshot().dirty).toBe(false);
  });

  it('a yellow-picked ROOT copies its children and a cut empties the page — the root survives', () => {
    const session = open();
    session.toggleMultiSelect('home');
    expect(session.copySelection().map((b) => b.id), 'the root is a page, its children are the blocks')
      .toEqual(['card', 'other']);
    session.removeSelection();
    expect(session.snapshot().doc!.id, 'the page itself cannot leave').toBe('home');
    expect(session.snapshot().doc!.children).toHaveLength(0);
    session.undo();
    expect(session.snapshot().doc!.children.map((c) => c.id), 'one undo repopulates the page')
      .toEqual(['card', 'other']);
  });

  it('copying an EMPTY selected slot yields nothing, and cutting it records nothing', () => {
    const session = open();
    session.selectSlot('other', 'aside'); // 'other' has no children at all
    expect(session.copySelection()).toEqual([]);
    session.removeSelection();
    expect(session.snapshot().doc!.history, 'no phantom cut step in the history').toBeUndefined();
  });

  it('pasting nothing changes nothing', () => {
    const session = open();
    const doc = session.snapshot().doc!;
    session.pasteNodes([]);
    expect(session.snapshot().doc).toBe(doc);
  });

  it('two pastes of the same blocks never collide: every arrival is renumbered against the grown page', () => {
    const session = open();
    session.selectNode('leaf');
    const blocks = session.copySelection();
    session.selectNode('other');
    session.pasteNodes(blocks);
    session.pasteNodes(blocks);
    const ids: string[] = [];
    (function walk(n: IBlueprintNodeDoc) {
      ids.push(n.id);
      for (const c of n.children ?? []) walk(c);
    })(session.snapshot().doc!);
    expect(new Set(ids).size, 'every id in the page is unique').toBe(ids.length);
  });

  it('a multi-block paste keeps the order of the copied regions', () => {
    const session = open();
    session.toggleMultiSelect('mid');
    session.toggleMultiSelect('second');
    const blocks = session.copySelection();
    expect(blocks.map((b) => b.reference)).toEqual([
      '_ns_shop_t_component_n_mid_v_0_0_1',
      '_ns_shop_t_component_n_second_v_0_0_1',
    ]);
    session.selectNode('other');
    session.pasteNodes(blocks);
    const root = session.snapshot().doc!;
    expect(root.children.slice(2).map((c) => c.reference), 'landed in the same order').toEqual([
      '_ns_shop_t_component_n_mid_v_0_0_1',
      '_ns_shop_t_component_n_second_v_0_0_1',
    ]);
  });

  it('a stale insertion point (its parent hand-removed from the doc) falls back instead of vanishing the paste', () => {
    const session = open();
    session.selectNode('leaf');
    const blocks = session.copySelection();
    session.setInsertionPoint({ parentId: 'mid', slot: 'default', index: 0 });
    // the doc moves on underneath: mid leaves through the ordinary remove
    session.removeNode('mid');
    expect(session.snapshot().insertionPoint, 'the point died with its parent').toBeNull();
    session.selectNode('other');
    session.pasteNodes(blocks);
    expect(session.snapshot().doc!.children, 'the paste landed by the selection instead').toHaveLength(3);
  });

  it('a cut of two DISCONNECTED regions is still one step', () => {
    const session = open();
    session.toggleMultiSelect('leaf');
    session.toggleMultiSelect('second');
    session.removeSelection();
    expect(findIn(session, 'mid').children, 'both regions left').toHaveLength(0);
    expect(findIn(session, 'card').children.map((c) => c.id)).toEqual(['mid']);
    session.undo();
    expect(findIn(session, 'mid').children.map((c) => c.id), 'one undo brings both back').toEqual(['leaf']);
    expect(findIn(session, 'card').children.map((c) => c.id)).toEqual(['mid', 'second']);
  });

  it('any fresh edit clears the redo list — a paste included', () => {
    const session = open();
    session.selectNode('leaf');
    const blocks = session.copySelection();
    session.updateNodeSettings('other', { a: 1 });
    session.undo();
    expect(session.snapshot().doc!.redo, 'a step waits on the redo list').toHaveLength(1);
    session.selectNode('other');
    session.pasteNodes(blocks);
    expect(session.snapshot().doc!.redo, 'the paste is the fork — the undone future is gone').toBeUndefined();
  });

  it('undo stops at the buffer floor: steps beyond the cap are gone for good', () => {
    const session = open();
    for (let i = 0; i < PAGE_HISTORY_LIMIT + 3; i += 1) session.updateNodeSettings('other', { step: i });
    for (let i = 0; i < PAGE_HISTORY_LIMIT; i += 1) session.undo();
    const floor = session.snapshot().doc!;
    session.undo();
    expect(session.snapshot().doc, 'the extra undo is a no-op, not a corruption').toBe(floor);
    expect(findIn(session, 'other').settings, 'the floor is the oldest REMEMBERED page, not the original')
      .toEqual({ step: 2 });
  });

  it('a mixed cut/paste/undo/redo round trip returns the very page, byte for byte', () => {
    const session = open();
    session.selectNode('mid');
    const blocks = session.copySelection();
    session.selectNode('other');
    session.pasteNodes(blocks);
    session.toggleMultiSelect('second');
    session.removeSelection();
    const edited = session.snapshot().doc!;
    session.undo();
    session.undo();
    session.redo();
    session.redo();
    expect(session.snapshot().doc, 'the redone page IS the edited page').toEqual(edited);
    session.undo();
    session.undo();
    expect(session.snapshot().doc!.children, 'and the full way back is the opened page')
      .toEqual(deepPage().children);
  });

  it('an unrelated edit leaves the selected slot alone; removing its parent takes it', () => {
    const session = open();
    session.selectSlot('mid', 'default');
    session.updateNodeSettings('other', { a: 1 });
    expect(session.snapshot().selectedSlot, 'editing elsewhere does not steal the slot')
      .toEqual({ parentId: 'mid', slot: 'default' });
    session.removeNode('mid');
    expect(session.snapshot().selectedSlot, 'a slot cannot outlive its parent').toBeNull();
  });

  it('a document opened WITH its stacks is undoable at once — both live in the draft', () => {
    const first = new EditingSession();
    first.openPage('home', 'draft-abcdef', deepPage());
    first.updateNodeSettings('other', { a: 1 });
    first.undo();
    const persisted = first.snapshot().doc!;

    const second = new EditingSession();
    second.openPage('home', 'draft-abcdef', persisted);
    second.redo();
    expect((second.snapshot().doc!.children[1].settings), 'a redo from disk replays the step').toEqual({ a: 1 });
    second.undo();
    second.undo();
    expect(second.snapshot().doc!.children[1].settings, 'and undo keeps walking the persisted history')
      .toBeUndefined();
  });

  it('openPage resets every mode — selection, slot, picks, point, declared slots', () => {
    const session = open();
    session.toggleMultiSelect('card');
    session.setDeclaredSlots([{ parentId: 'card', slot: 'extra' }]);
    session.openPage('home', 'draft-other1', deepPage());
    const state = session.snapshot();
    expect(state.selectedNodeId, 'the fresh page starts at its root').toBe('home');
    expect(state.multiSelectedIds).toEqual([]);
    expect(state.selectedSlot).toBeNull();
    expect(state.insertionPoint).toBeNull();
    expect(state.declaredSlots, 'a new page\'s preview re-reports its own slots').toEqual([]);
  });
});

describe('EditingSession: the move mode — one node travels, everything else steps aside', () => {
  // its own EXCLUSIVE mode (isolation keeps modes from breeding emergent bugs): entering it
  // dissolves every selection and vice versa; the commit is one 'move' step through the channel
  const deepPage = () => page([
    {
      ...node('card'),
      children: [{ ...node('mid'), children: [node('leaf')] }, node('second', 'footer')],
    },
    node('other'),
  ]);
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', deepPage());
    return session;
  };

  it('entering the mode dissolves the selections, and any selection dissolves the mode', () => {
    const session = open();
    session.toggleMultiSelect('other');
    session.startMove('card');
    expect(session.snapshot().movingNodeId).toBe('card');
    expect(session.snapshot().multiSelectedIds).toEqual([]);
    expect(session.snapshot().selectedNodeId).toBeNull();
    session.selectNode('other');
    expect(session.snapshot().movingNodeId, 'a plain selection leaves no mode behind').toBeNull();
  });

  it('the root does not move', () => {
    const session = open();
    session.startMove('home');
    expect(session.snapshot().movingNodeId).toBeNull();
  });

  it('an inspected revision offers no mode that edits: no move, no insertion point', () => {
    const session = new EditingSession();
    session.openRevision('home', 3, deepPage());
    session.startMove('card');
    expect(session.snapshot().movingNodeId, 'a revision does not enter the move mode').toBeNull();
    session.setInsertionPoint({ parentId: 'home', slot: 'default', index: 0 });
    expect(session.snapshot().insertionPoint, 'nor names a place to insert').toBeNull();
    session.removeNode('card');
    expect(session.snapshot().doc!.children.map((c) => c.id), 'and the tree stays as published').toEqual(['card', 'other']);
  });

  it('moving DOWN within a slot survives the index shift', () => {
    // "after other" is index 2 of a document that still holds card at index 0 — the anchor
    // conversion is what keeps the landing honest once card is out
    const session = open();
    session.startMove('card');
    session.commitMove('home', 'default', 2);
    expect(session.snapshot().doc!.children.map((c) => c.id)).toEqual(['other', 'card']);
    expect(session.snapshot().movingNodeId, 'the mode ends with the landing').toBeNull();
    expect(session.snapshot().selectedNodeId, 'the traveller comes out selected').toBe('card');
    expect(session.snapshot().doc!.history!.at(-1)!.action).toEqual({ type: 'move', nodeId: 'card' });
  });

  it('moving into another parent adopts the target slot; children come along untouched', () => {
    const session = open();
    session.startMove('other');
    session.commitMove('card', 'footer', 0);
    const card = session.snapshot().doc!.children[0];
    expect(card.children.filter((c) => c.slot === 'footer').map((c) => c.id)).toEqual(['other', 'second']);
    session.undo();
    session.startMove('second'); // sits in card#footer
    session.commitMove('home', 'default', 2);
    const moved = session.snapshot().doc!.children[2];
    expect(moved.id).toBe('second');
    expect('slot' in moved, 'the footer stamp stayed with the old parent').toBe(false);
  });

  it('a cycle is refused whole: no edit, no history, the mode just ends', () => {
    const session = open();
    const doc = session.snapshot().doc!;
    session.startMove('card');
    session.commitMove('mid', 'default', 0); // mid lives inside card
    expect(session.snapshot().doc, 'the document did not even change identity').toBe(doc);
    expect(session.snapshot().movingNodeId).toBeNull();
  });

  it('the same place is a no-op, not a phantom step', () => {
    const session = open();
    session.startMove('card');
    session.commitMove('home', 'default', 0); // right before itself
    expect(session.snapshot().doc!.history, 'nothing to undo').toBeUndefined();
    expect(session.snapshot().movingNodeId).toBeNull();
  });

  it('one undo takes the whole journey back', () => {
    const session = open();
    session.startMove('leaf');
    session.commitMove('home', 'default', 2);
    expect(session.snapshot().doc!.children.map((c) => c.id)).toEqual(['card', 'other', 'leaf']);
    session.undo();
    const mid = session.snapshot().doc!.children[0].children[0];
    expect(mid.children.map((c) => c.id), 'leaf is home again').toEqual(['leaf']);
  });

  it('an edit that removes the traveller ends the mode', () => {
    const session = open();
    session.startMove('leaf');
    session.removeNode('mid');
    expect(session.snapshot().movingNodeId).toBeNull();
  });
});

describe('EditingSessionHub: many sessions, one ACTIVE facade', () => {
  // the multi-canvas substrate: every canvas owns a session under its tab key, everyone else
  // holds the hub's `active` facade — a session-shaped Proxy routing to the current session

  it('the facade routes calls to the current session and re-emits its changes', () => {
    const hub = new EditingSessionHub();
    let ticks = 0;
    hub.active.subscribe(() => {
      ticks += 1;
    });
    hub.active.openPage('home', 'draft-abcdef', page([node('card')]));
    expect(hub.active.snapshot().pageName, 'a call went through the facade into the session').toBe('home');
    expect(ticks, 'and the change came back out through it').toBeGreaterThan(0);
  });

  it('the first binder ADOPTS the default session — work begun before any canvas rides along', () => {
    const hub = new EditingSessionHub();
    hub.active.openPage('home', 'draft-abcdef', page([node('card')]));
    const owned = hub.sessionFor('canvas-tab');
    expect(owned.snapshot().pageName, 'the very session, not a copy').toBe('home');
    hub.activate('canvas-tab');
    expect(hub.activeKey()).toBe('canvas-tab');
    expect(hub.active.snapshot().pageName, 'the facade still shows the adopted work').toBe('home');
  });

  it('the second binder starts fresh, and a switch moves every facade reader at once', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.activate('one');
    const second = hub.sessionFor('two');
    expect(second.snapshot().doc, 'no adoption for the second canvas — it starts empty').toBeNull();
    second.openPage('other', 'draft-other1', page([node('card')]));

    let notified = 0;
    hub.active.subscribe(() => {
      notified += 1;
    });
    hub.activate('two');
    expect(notified, 'the switch itself notifies the facade subscribers').toBe(1);
    expect(hub.active.snapshot().pageName, 'and the facade now reads the other canvas').toBe('other');
  });

  it('after a switch the OLD session no longer wakes facade subscribers', () => {
    const hub = new EditingSessionHub();
    const first = hub.sessionFor('one');
    first.openPage('home', 'draft-abcdef', page([node('card')]));
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('card')]));
    hub.activate('two');

    let notified = 0;
    hub.active.subscribe(() => {
      notified += 1;
    });
    first.selectNode(null);
    expect(notified, 'the inactive session is somebody else\'s story').toBe(0);
    second.selectNode(null);
    expect(notified, 'the active one speaks through the facade').toBe(1);
  });
});

describe('EditingSession: hover — ephemeral, never a mode', () => {
  it('hoverNode marks a known node, drops unknown ids, and disturbs no selection', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([node('card')]));
    session.selectNode('card');

    session.hoverNode('card');
    expect(session.snapshot().hoveredNodeId).toBe('card');
    expect(session.snapshot().selectedNodeId, 'the selection did not move').toBe('card');

    session.hoverNode('never-existed');
    expect(session.snapshot().hoveredNodeId, 'an id the draft does not know reads as nothing').toBeNull();

    session.hoverNode('card');
    session.hoverNode(null);
    expect(session.snapshot().hoveredNodeId).toBeNull();
  });

  it('an unchanged hover wakes no subscriber', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([node('card')]));
    session.hoverNode('card');
    let ticks = 0;
    session.subscribe(() => {
      ticks += 1;
    });
    session.hoverNode('card');
    expect(ticks, 'same node — no notify').toBe(0);
  });

  it('an edit that removes the hovered node clears the hover', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([node('card')]));
    session.hoverNode('card');
    session.removeNode('card');
    expect(session.snapshot().hoveredNodeId).toBeNull();
  });
});

describe('EditingSessionHub: the SELECTION facade follows the last pick, not the pointer', () => {
  // hover ACTIVATES sessions (focus follows the pointer across canvases) — the settings panel
  // holds this facade instead, and keeps its subject until a selection changes somewhere

  it('activation alone does not move the selection anchor; a select does', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.activate('one');
    hub.sessionFor('one').selectNode('card');

    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('badge')]));
    // the open selected the OTHER page's root — the anchor followed that deliberate act
    expect(hub.selection.snapshot().pageName).toBe('other');

    hub.sessionFor('one').selectNode('card');
    hub.sessionFor('one').selectNode(null);
    hub.sessionFor('one').selectNode('card');
    expect(hub.selection.snapshot().pageName, 'the pick pulled the anchor back').toBe('home');

    // a hover elsewhere activates — and the anchor stays put
    hub.activate('two');
    second.hoverNode('badge');
    expect(hub.active.snapshot().pageName, 'the active facade follows the pointer').toBe('other');
    expect(hub.selection.snapshot().pageName, 'the selection facade does not').toBe('home');
    expect(hub.selection.snapshot().selectedNodeId).toBe('card');
  });

  it('re-picking the node ALREADY selected there is still an act — the anchor comes back', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.sessionFor('one').selectNode('card');
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('badge')]));
    expect(hub.selection.snapshot().pageName, 'the open moved the anchor away').toBe('other');

    // session one's selection is 'card' ALREADY — the ids will not differ, the gesture must
    hub.sessionFor('one').selectNode('card');
    expect(hub.selection.snapshot().pageName, 'the repeated pick still pulled the anchor').toBe('home');
  });

  it('a selection change in a NON-active session still moves the anchor and notifies', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('badge')]));
    hub.activate('one');
    hub.sessionFor('one').selectNode('card');

    let notified = 0;
    hub.selection.subscribe(() => {
      notified += 1;
    });
    second.selectNode('badge');
    expect(notified, 'the anchor listeners heard about it').toBeGreaterThan(0);
    expect(hub.selection.snapshot().selectedNodeId).toBe('badge');
    expect(hub.activeKey(), 'while the ACTIVE canvas never changed').toBe('one');
  });

  it('edits in the anchored session keep flowing to selection subscribers', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.sessionFor('one').selectNode('card');
    let notified = 0;
    hub.selection.subscribe(() => {
      notified += 1;
    });
    hub.sessionFor('one').updateNodeSettings('card', { title: 'hello' });
    expect(notified, 'the shown node\'s document changed — the panel must re-read').toBeGreaterThan(0);
    // …and the facade routes ACTIONS to the anchored session too
    hub.activate('two');
    hub.selection.updateNodeSettings('card', { title: 'again' });
    const doc = hub.sessionFor('one').snapshot().doc!;
    expect(JSON.stringify(doc), 'the write landed in the anchored session').toContain('again');
  });
});

describe('EditingSessionHub: hover BORROWS the focus, the release returns it to the anchor', () => {
  // the invariant: at rest (the pointer over no canvas) the tree shows the canvas of the
  // SELECTED node — a hover shows another canvas only for as long as the pointer stays there

  function hubWithAnchorOnOne() {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.sessionFor('two').openPage('other', 'draft-other1', page([node('badge')]));
    hub.sessionFor('one').selectNode('card'); // the pick anchors one
    hub.activate('one');
    return hub;
  }

  it('borrow switches the active facade; the release lands it on the selection anchor', () => {
    const hub = hubWithAnchorOnOne();
    hub.borrow('two');
    expect(hub.activeKey(), 'the tree follows the hover').toBe('two');
    expect(hub.active.snapshot().pageName).toBe('other');
    hub.release('two');
    expect(hub.activeKey(), 'the leave hands the focus back to the selection').toBe('one');
    expect(hub.active.snapshot().selectedNodeId).toBe('card');
  });

  it('a deliberate activation while borrowed cancels the loan — the release keeps it', () => {
    const hub = hubWithAnchorOnOne();
    hub.borrow('two');
    hub.activate('two'); // a pointerdown in the second canvas
    hub.release('two');
    expect(hub.activeKey(), 'deliberate focus survives the pointer leaving').toBe('two');
  });

  it('hovering the canvas that already has the focus borrows nothing — its leave keeps it', () => {
    const hub = hubWithAnchorOnOne();
    hub.activate('two'); // its tab picked: the anchor's canvas is now hidden behind it
    hub.borrow('two');
    hub.release('two');
    expect(hub.activeKey(), 'the leave does not pull the tree to the hidden canvas').toBe('two');
    expect(hub.anchorKey(), 'and the settings keep their subject').toBe('one');
  });

  it('focus: the active session and the anchor at once (the canvas in front after a reload)', () => {
    const hub = hubWithAnchorOnOne();
    hub.focus('two');
    expect([hub.activeKey(), hub.anchorKey()]).toEqual(['two', 'two']);
  });

  it('releasing an unborrowed focus is a no-op', () => {
    const hub = hubWithAnchorOnOne();
    hub.activate('two');
    hub.release('two');
    expect(hub.activeKey()).toBe('two');
    hub.release('one');
    expect(hub.activeKey()).toBe('two');
  });

  it('a pick INSIDE the borrowed canvas keeps it after the release — the anchor moved there', () => {
    const hub = hubWithAnchorOnOne();
    hub.borrow('two');
    hub.sessionFor('two').selectNode('badge');
    hub.release('two');
    expect(hub.activeKey(), 'the loan resolved into ownership').toBe('two');
  });

  it('crossing canvases out of order: a later borrow is not undone by an earlier release', () => {
    const hub = hubWithAnchorOnOne();
    hub.sessionFor('three').openPage('third', 'draft-third1', page([node('card')]));
    hub.sessionFor('one').selectNode('card'); // anchor back to one after the open
    hub.borrow('three');
    hub.release('two'); // a stale leave from a canvas that is not the borrower
    expect(hub.activeKey(), 'the stale release changed nothing').toBe('three');
  });
});

describe('EditingSessionHub: one blue block per workspace (retireSelection is not an act)', () => {
  it('a quiet surrender clears the blue selection and moves NO anchor', () => {
    const hub = new EditingSessionHub();
    const first = hub.sessionFor('one');
    first.openPage('home', 'draft-abcdef', page([node('card')]));
    first.selectNode('card');
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('badge')]));
    second.selectNode('badge');
    expect(hub.selection.snapshot().selectedNodeId, 'the pick anchored the second').toBe('badge');

    // the first canvas sees the anchor elsewhere and lets go — the anchor must NOT come back
    first.retireSelection();
    expect(first.snapshot().selectedNodeId, 'the blue left the first session').toBeNull();
    expect(first.snapshot().selectedSlot).toBeNull();
    expect(hub.selection.snapshot().selectedNodeId, 'the anchor stayed with the real pick').toBe('badge');
    expect(hub.anchorKey()).toBe('two');
  });
});

describe('EditingSessionHub: a closed canvas retires its session', () => {
  it('retiring the ACTIVE and ANCHORED session falls back to a remaining one with a doc', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('badge')]));
    hub.activate('two');
    expect(hub.anchorKey(), 'the open anchored the second').toBe('two');

    let activeTicks = 0;
    let selectionTicks = 0;
    hub.active.subscribe(() => {
      activeTicks += 1;
    });
    hub.selection.subscribe(() => {
      selectionTicks += 1;
    });
    hub.retire('two');

    expect(hub.keys()).toEqual(['one']);
    expect(hub.activeKey(), 'the tree lands on the canvas that is left').toBe('one');
    expect(hub.active.snapshot().pageName).toBe('home');
    expect(hub.selection.snapshot().pageName, 'the settings follow the same fallback').toBe('home');
    expect(activeTicks).toBeGreaterThan(0);
    expect(selectionTicks).toBeGreaterThan(0);
    // the retired session is nobody's story now — its late changes wake no facade
    activeTicks = 0;
    second.selectNode('badge');
    expect(activeTicks).toBe(0);
    expect(hub.anchorKey(), 'nor does a late pick in it move the anchor').toBe('one');
  });

  it('the LAST session leaving re-seeds an empty default — the placeholders\' state', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.activate('one');
    hub.retire('one');
    expect(hub.keys()).toEqual(['default']);
    expect(hub.active.snapshot().doc, 'no doc: the tree shows its placeholder').toBeNull();
    expect(hub.selection.snapshot().doc, 'and so do the settings').toBeNull();
  });

  it('retiring a bystander session touches neither facade', () => {
    const hub = new EditingSessionHub();
    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.activate('one');
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('badge')]));
    hub.sessionFor('one').selectNode('card'); // the anchor comes back to one
    hub.retire('two');
    expect(hub.activeKey()).toBe('one');
    expect(hub.anchorKey()).toBe('one');
    expect(hub.selection.snapshot().selectedNodeId).toBe('card');
  });
});

describe('EditingSessionHub: the facade survives render-time capture', () => {
  it('snapshot is ONE stable function that reads the session active at CALL time', () => {
    // react's useSyncExternalStore caches the getSnapshot it was rendered with — a snapshot
    // bound at property-access time would keep reading the pre-switch session forever, and
    // every post-switch notify would look like "nothing changed" (the silent-bailout bug)
    const hub = new EditingSessionHub();
    const capturedBeforeSwitch = hub.active.snapshot;
    expect(hub.active.snapshot, 'stable identity across accesses').toBe(capturedBeforeSwitch);

    hub.sessionFor('one').openPage('home', 'draft-abcdef', page([node('card')]));
    hub.activate('one');
    const second = hub.sessionFor('two');
    second.openPage('other', 'draft-other1', page([node('card')]));
    hub.activate('two');
    expect(capturedBeforeSwitch().pageName, 'the captured function follows the switch').toBe('other');
  });
});

describe('EditingSession: a prefab is open', () => {
  it('knows what is open, and its open fields change in one undoable step each', () => {
    const session = new EditingSession();
    session.openPage('frame', 'd00dfeed-1234', page([node('a')]), 'prefabs');
    expect(session.snapshot().kind).toBe('prefabs');
    session.setPrefabFields([{ node: 'a', setting: 'text', label: 'Text' }]);
    expect(session.snapshot().doc!.fields).toEqual([{ node: 'a', setting: 'text', label: 'Text' }]);
    expect(session.snapshot().dirty).toBe(true);
    session.setPrefabFields([]);
    expect('fields' in session.snapshot().doc!, 'no open field leaves no list behind').toBe(false);
    session.undo();
    expect(session.snapshot().doc!.fields).toHaveLength(1);
    // a page opened after it is a page again
    session.openPage('home', 'd00dfeed-5678', page([]));
    expect(session.snapshot().kind).toBe('pages');
  });
});

describe('EditingSession: the page\'s words in other languages', () => {
  it('merges per language, keeps the original meta, and an emptied word — then language — leaves the doc', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', { ...page([]), meta: { title: 'Tenses', date: '2026-01-01' } });
    session.setPageMetaWords({ ru: { title: 'Времена', description: 'Урок' }, es: { title: 'Tiempos' } });
    expect(session.snapshot().doc?.meta).toEqual({
      title: 'Tenses',
      date: '2026-01-01',
      i18n: { ru: { title: 'Времена', description: 'Урок' }, es: { title: 'Tiempos' } },
    });
    session.setPageMeta({ title: 'Tenses!' });
    expect(session.snapshot().doc?.meta?.i18n?.ru?.title, 'an edit of the original keeps the translations').toBe('Времена');
    session.setPageMetaWords({ es: { title: '' }, ru: { description: '' } });
    expect(session.snapshot().doc?.meta?.i18n).toEqual({ ru: { title: 'Времена' } });
    session.setPageMetaWords({ ru: { title: '' } });
    expect('i18n' in (session.snapshot().doc?.meta ?? {})).toBe(false);
  });
});

describe('EditingSession: a step and what follows it', () => {
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([{ ...node('i18n'), settings: { values: {} } }]));
    return session;
  };

  it('links folded into an insert: one step, one undo takes the block and its links back', () => {
    const session = open();
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', { text: 'Hello' });
    const doc = session.snapshot().doc!;
    const step = doc.history!.at(-1)!.action;
    const fresh = doc.children[1].id;
    expect(session.amendStep(step, [
      { nodeId: 'i18n', patch: { values: { k: { en: 'Hello' } } } },
      { nodeId: fresh, patch: { text: { $ref: 'i18n/k' } } },
    ])).toBe(true);
    const amended = session.snapshot().doc!;
    expect(amended.history, 'no step of its own').toHaveLength(1);
    expect(amended.children[0].settings).toEqual({ values: { k: { en: 'Hello' } } });
    expect(amended.children[1].settings).toEqual({ text: { $ref: 'i18n/k' } });

    session.undo();
    expect(session.snapshot().doc!.children.map((c) => c.id)).toEqual(['i18n']);
    expect(session.snapshot().doc!.children[0].settings, 'the provider as before the insert').toEqual({ values: {} });
  });

  it('the author did something meanwhile: the links are a step of their own', () => {
    const session = open();
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', { text: 'Hello' });
    const step = session.snapshot().doc!.history!.at(-1)!.action;
    session.updateNodeSettings('i18n', { notes: 'typed' });
    expect(session.amendStep(step, [{ nodeId: 'i18n', patch: { values: { k: { en: 'Hello' } } } }])).toBe(false);
    expect(session.snapshot().doc!.history).toHaveLength(3);
    expect(session.snapshot().doc!.children[0].settings).toMatchObject({ values: { k: { en: 'Hello' } } });
  });

  it('the switch is a node flag, an undoable step; off leaves no trace', () => {
    const session = open();
    session.setNodeAutoBind('i18n', true);
    expect(session.snapshot().doc!.children[0].autoBind).toBe(true);
    session.setNodeAutoBind('i18n', false);
    expect('autoBind' in session.snapshot().doc!.children[0]).toBe(false);
    session.undo();
    expect(session.snapshot().doc!.children[0].autoBind).toBe(true);
  });
});

describe('EditingSession: a prefab\'s own block selected — seen, never edited', () => {
  // a prefab node on the page; the preview knows its blocks as `<prefabNode>/<block>`
  const open = () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([node('frame'), node('after')]));
    return session;
  };

  it('is hovered and selected while its prefab node is on the page', () => {
    const session = open();
    session.hoverNode('frame/brand');
    expect(session.snapshot().hoveredNodeId).toBe('frame/brand');
    session.hoverNode('gone/brand');
    expect(session.snapshot().hoveredNodeId, 'a block of a prefab no longer here is nothing').toBeNull();
    session.selectNode('frame/brand');
    expect(session.snapshot().selectedNodeId).toBe('frame/brand');
  });

  it('nothing is removed, inserted into or copied from it', () => {
    const session = open();
    session.selectNode('frame/brand');
    const before = session.snapshot().doc!;
    session.removeNode('frame/brand');
    session.insertNode('_ns_shop_t_component_n_text_v_0_0_1', {});
    session.removeSelection();
    expect(session.snapshot().doc, 'no step at all').toBe(before);
    expect(session.copySelection()).toEqual([]);
  });

  it('a paste lands after its prefab node, the page\'s own block', () => {
    const session = open();
    session.selectNode('frame/brand');
    session.pasteNodes([node('pasted')]);
    expect(session.snapshot().doc!.children.map((c) => c.id)).toEqual(['frame', 'node-1', 'after']);
  });

  it('stays selected through an undo, while its prefab node does', () => {
    const session = open();
    session.updateNodeSettings('after', { title: 'x' });
    session.selectNode('frame/brand');
    session.undo();
    expect(session.snapshot().selectedNodeId).toBe('frame/brand');
  });
});

describe('EditingSession: blocks updated to newer versions', () => {
  it('each node takes its new reference and settings; children stay; one undo takes it all back', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([{ ...node('card'), settings: { title: 'Old' }, children: [node('inner')] }, node('button')]));
    const before = session.snapshot().doc!;
    session.upgradeNodes([
      { nodeId: 'card', reference: '_ns_shop_t_component_n_card_v_0_0_2', settings: { title: 'Old', look: 'flat' } },
      { nodeId: 'button', reference: '_ns_shop_t_component_n_button_v_0_0_2', settings: {} },
    ]);
    const after = session.snapshot().doc!;
    expect(after.children.map((c) => c.reference)).toEqual(['_ns_shop_t_component_n_card_v_0_0_2', '_ns_shop_t_component_n_button_v_0_0_2']);
    expect(after.children[0].settings).toEqual({ title: 'Old', look: 'flat' });
    expect(after.children[0].children.map((c) => c.id), 'what the block holds stays').toEqual(['inner']);
    expect(after.history, 'one step').toHaveLength(1);
    session.undo();
    expect(session.snapshot().doc!.children).toEqual(before.children);
  });
});

describe('EditingSession: the page draft\'s blocks from drafts', () => {
  // the version menu writes the rules (ADR-0076): one undoable step, the root's own field
  it('sets and clears the rules in one step each, and undo brings them back', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', page([node('card')]));

    session.setPreviewOverride('shop.card:3');
    expect(session.snapshot().doc!.previewOverride).toBe('shop.card:3');
    expect(session.snapshot().doc!.history).toHaveLength(1);
    expect(session.snapshot().dirty).toBe(true);

    session.setPreviewOverride(null);
    expect(session.snapshot().doc!.previewOverride, 'no rules — no field').toBeUndefined();
    expect('previewOverride' in session.snapshot().doc!).toBe(false);

    session.undo();
    expect(session.snapshot().doc!.previewOverride).toBe('shop.card:3');
  });

  it('the same rules again are no step', () => {
    const session = new EditingSession();
    session.openPage('home', 'draft-abcdef', { ...page([node('card')]), previewOverride: 'shop.card:3' });
    session.setPreviewOverride('shop.card:3');
    session.setPreviewOverride('');
    session.setPreviewOverride(null);
    expect(session.snapshot().doc!.history).toHaveLength(1);
    expect(session.snapshot().doc!.previewOverride).toBeUndefined();
  });
});
