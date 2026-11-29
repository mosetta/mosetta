import { describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '@mosetta/content';
import { EditorRequestError } from '../src/errors';
import { CanvasOverlayModel } from '../tiles/canvas/canvasOverlayModel';
import { CanvasClipboardController } from '../tiles/canvas/canvasClipboard';
import type { INodeBox, ISlotBox } from '../tiles/previewBridge/previewBridgeCommon';

const REF_ROOT = '_ns_kit_t_component_n_page_v_0_0_1';
const REF_HEAD = '_ns_kit_t_component_n_heading_v_0_0_1';
const REF_CARD = '_ns_kit_t_component_n_card_v_0_0_1';
const REF_PREFAB = '_ns_site_t_prefab_n_hero_v_live';

const box = (id: string, reference: string, x: number, y: number, width = 200, height = 50): INodeBox => ({
  id, reference, depth: 1, x, y, width, height,
});

describe('CanvasOverlayModel', () => {
  it('collects references, prefab node ids, and parent links across a blueprint tree', () => {
    const doc: IPageDoc = {
      id: 'root',
      reference: REF_ROOT,
      children: [
        { id: 'n1', reference: REF_HEAD, children: [] },
        { id: 'p1', reference: REF_PREFAB, children: [{ id: 'n2', reference: REF_CARD, children: [] }] },
      ],
    };
    expect(CanvasOverlayModel.shortName(REF_HEAD)).toBe('heading');
    expect(CanvasOverlayModel.referencesOf(doc)).toEqual([REF_ROOT, REF_HEAD, REF_PREFAB, REF_CARD]);
    expect(CanvasOverlayModel.unitNodeIds(doc)).toEqual(['p1']);
    expect(CanvasOverlayModel.parentOfNode(doc, 'n2')?.id).toBe('p1');
    expect(CanvasOverlayModel.parentOfNode(doc, 'root')).toBeNull();
  });

  it('computes root ghosts for empty and populated pages and suppresses ghosts on read-only revisions', () => {
    const emptyDoc: IPageDoc = { id: 'root', reference: REF_ROOT, children: [] };
    const emptyGhosts = CanvasOverlayModel.computeGhosts({
      doc: emptyDoc, revision: null, selectedId: null, liveSlots: [], byId: new Map(),
    });
    expect(emptyGhosts).toHaveLength(1);
    expect(emptyGhosts[0].point.testId).toBe('inspector-add-child-after-button');

    expect(CanvasOverlayModel.computeGhosts({
      doc: emptyDoc, revision: 3, selectedId: null, liveSlots: [], byId: new Map(),
    })).toEqual([]);

    const doc: IPageDoc = {
      id: 'root',
      reference: REF_ROOT,
      children: [
        { id: 'a', reference: REF_HEAD, children: [] },
        { id: 'b', reference: REF_CARD, children: [] },
      ],
    };
    const byId = new Map<string, INodeBox>([
      ['a', box('a', REF_HEAD, 10, 40, 300, 50)],
      ['b', box('b', REF_CARD, 10, 110, 300, 80)],
    ]);
    const ghosts = CanvasOverlayModel.computeGhosts({ doc, revision: null, selectedId: 'root', liveSlots: [], byId });
    expect(ghosts.map((g) => g.side)).toEqual(['start', 'end']);
    expect(ghosts[0].at).toEqual({ x: 10, y: 22 });
    expect(ghosts[1].at).toEqual({ x: 10, y: 190 });
  });

  it('offers glued sibling ghosts along sibling axis plus free ghosts for empty declared slots', () => {
    const doc: IPageDoc = {
      id: 'root',
      reference: REF_ROOT,
      children: [
        { id: 'a', reference: REF_CARD, children: [] },
        { id: 'b', reference: REF_CARD, children: [] },
      ],
    };
    const byId = new Map<string, INodeBox>([
      ['a', box('a', REF_CARD, 0, 20, 100, 40)],
      ['b', box('b', REF_CARD, 120, 20, 100, 40)],
    ]);
    const liveSlots: ISlotBox[] = [{
      ownerId: 'a', slot: 'body', max: 'many', min: 0, filled: 0, x: 12, y: 28, area: { x: 10, y: 25, width: 80, height: 30 },
    }];
    const ghosts = CanvasOverlayModel.computeGhosts({ doc, revision: null, selectedId: 'a', liveSlots, byId });
    expect(ghosts.map((g) => g.place)).toEqual(['free', 'left', 'right']);
    expect(ghosts[0].point.title).toBe('add into card#body');
  });

  it('computes side target and page settings placement inside stage bounds', () => {
    const placement = CanvasOverlayModel.pageSettingsPlacement(340, { width: 500, height: 400 });
    expect(placement).toEqual({ x: 152, y: 8, width: 340, maxHeight: 384, fromBottom: false, side: 'below' });
  });
});

describe('CanvasClipboardController', () => {
  it('throws EditorRequestError when share endpoint fails or omits url', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response('fail', { status: 503 })) as typeof fetch;
    try {
      await expect(CanvasClipboardController.sharedPreviewLink('tok', '/')).rejects.toBeInstanceOf(EditorRequestError);
      globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
      await expect(CanvasClipboardController.sharedPreviewLink('tok', '/')).rejects.toBeInstanceOf(EditorRequestError);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
