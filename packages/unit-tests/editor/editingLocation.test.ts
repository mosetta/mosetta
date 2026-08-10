// The address-bar codec for open canvases: `?canvas=<tabId>__<page>__<draftId>~…`. The address
// is USER-VISIBLE state — hand-mangled values must degrade to "that entry stays closed", never
// to a broken workbench.
import { describe, expect, it } from 'vitest';
import { parseOpenCanvases, serializeOpenCanvases } from '../../editor/modules/content/editingLocation';

describe('open-canvas address codec', () => {
  it('round-trips the open set', () => {
    const entries = [
      { tabId: 'canvas', page: 'home', draftId: '4a1b2c3d-0e5f-4a6b-8c7d-9e0f1a2b3c4d' },
      { tabId: 'component:1', page: 'sandbox', draftId: 'workbench-draft' },
    ];
    const wire = serializeOpenCanvases(entries);
    expect(wire).toBe('canvas__home__4a1b2c3d-0e5f-4a6b-8c7d-9e0f1a2b3c4d~component:1__sandbox__workbench-draft');
    expect(parseOpenCanvases(wire)).toEqual(entries);
  });

  it('nothing open → null: the parameter leaves the address entirely', () => {
    expect(serializeOpenCanvases([])).toBeNull();
    expect(parseOpenCanvases(null)).toEqual([]);
    expect(parseOpenCanvases('')).toEqual([]);
  });

  it('a mangled entry is dropped, its neighbours survive', () => {
    expect(parseOpenCanvases('garbage~canvas__home__d1~too__many__fields__here~____')).toEqual([
      { tabId: 'canvas', page: 'home', draftId: 'd1' },
    ]);
  });
});
