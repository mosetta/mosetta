// The viewport presets of the Canvas: the three widths, the author's remembered choice in
// localStorage (and what happens when the storage is missing or broken), and the test a page's
// measurement is held to before the overlay draws it.
import { describe, expect, it } from 'vitest';
import { DiContainer } from '@mosetta/di';
import { frameFits, keepFrameSize } from '../tiles/canvas/canvasFrameWatch';
import {
  VIEWPORT_PRESET_TOKEN,
  VIEWPORT_STORAGE_KEY,
  ViewportPresetStore,
  ViewportPresets,
  ensureViewportPreset,
} from '../tiles/canvas/canvasViewportPresets';
import type { TViewportPreset } from '../tiles/canvas/canvasViewportPresets';

const memoryStorage = (seed: Record<string, string> = {}) => {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    dump: () => Object.fromEntries(map),
  };
};

const blocked = (): never => {
  throw new Error('blocked');
};

describe('the viewport presets', () => {
  it('are Desktop at the stage\u2019s own width, then Tablet and Mobile at a device\u2019s real width', () => {
    expect(ViewportPresets.ALL.map((preset) => [preset.id, preset.width])).toEqual([['desktop', null], ['tablet', 768], ['mobile', 390]]);
    expect(ViewportPresets.ALL.map((preset) => preset.label)).toEqual(['Desktop', 'Tablet', 'Mobile']);
    expect(ViewportPresets.DEFAULT).toBe('desktop');
    expect(ViewportPresets.isDevice('desktop')).toBe(false);
    expect(ViewportPresets.isDevice('tablet') && ViewportPresets.isDevice('mobile')).toBe(true);
  });

  it('give the frame its real width: the device\u2019s, or the stage\u2019s on Desktop', () => {
    expect(ViewportPresets.frameWidthOf('tablet', 1200)).toBe(768);
    expect(ViewportPresets.frameWidthOf('mobile', 1200)).toBe(390);
    expect(ViewportPresets.frameWidthOf('desktop', 1200)).toBe(1200);
    // a stage narrower than the device does not shrink the device: the stage scrolls instead
    expect(ViewportPresets.frameWidthOf('tablet', 500)).toBe(768);
  });

  it('fall back to Desktop for anything they do not know', () => {
    expect(ViewportPresets.of('mobile').width).toBe(390);
    expect(ViewportPresets.of('phone')).toBe(ViewportPresets.ALL[0]);
    expect(ViewportPresets.of(undefined)).toBe(ViewportPresets.ALL[0]);
    expect(ViewportPresets.of({ id: 'mobile' })).toBe(ViewportPresets.ALL[0]);
  });
});

describe('the remembered viewport choice', () => {
  it('is read back exactly as it was written, for every preset', () => {
    const storage = memoryStorage();
    expect(ViewportPresets.read(storage), 'nothing remembered yet').toBe('desktop');
    for (const preset of ViewportPresets.ALL) {
      ViewportPresets.write(storage, preset.id);
      expect(ViewportPresets.read(storage)).toBe(preset.id);
    }
    expect(storage.dump()).toEqual({ [VIEWPORT_STORAGE_KEY]: 'mobile' });
  });

  it('is Desktop again when what is stored is junk', () => {
    for (const junk of ['', 'phone', '{"viewport":"tablet"}', 'null', 'MOBILE', 'mobile ']) {
      expect(ViewportPresets.read(memoryStorage({ [VIEWPORT_STORAGE_KEY]: junk })), JSON.stringify(junk)).toBe('desktop');
    }
    expect(ViewportPresets.read(null), 'no storage at all').toBe('desktop');
    expect(ViewportPresets.read(undefined)).toBe('desktop');
  });

  it('survives a storage that throws on every call', () => {
    const throwing = { getItem: blocked, setItem: blocked };
    expect(ViewportPresets.read(throwing)).toBe('desktop');
    expect(() => ViewportPresets.write(throwing, 'mobile')).not.toThrow();
    expect(() => ViewportPresets.write(null, 'mobile')).not.toThrow();
  });

  it('starts from what is stored and tells its readers about each change, once', () => {
    const storage = memoryStorage({ [VIEWPORT_STORAGE_KEY]: 'tablet' });
    const store = new ViewportPresetStore(storage);
    const heard: TViewportPreset[] = [];
    const stop = store.subscribe(() => heard.push(store.snapshot()));
    expect(store.snapshot()).toBe('tablet');
    store.select('mobile');
    store.select('desktop');
    store.select('desktop');
    expect(heard, 'a change each, and nothing for choosing what is already chosen').toEqual(['mobile', 'desktop']);
    expect(storage.dump()[VIEWPORT_STORAGE_KEY], 'the last choice is what is kept').toBe('desktop');
    stop();
    store.select('tablet');
    expect(heard, 'a canvas gone from the page hears nothing more').toEqual(['mobile', 'desktop']);
  });

  it('is seen by a canvas mounted later, and holds for the page even where nothing can be stored', () => {
    const storage = memoryStorage();
    const first = new ViewportPresetStore(storage);
    first.select('mobile');
    expect(new ViewportPresetStore(storage).snapshot(), 'the canvas mounted after the pick').toBe('mobile');
    const forgetful = new ViewportPresetStore(null);
    forgetful.select('tablet');
    expect(forgetful.snapshot(), 'still the choice while the page lives').toBe('tablet');
    const broken = new ViewportPresetStore({ getItem: blocked, setItem: blocked });
    expect(() => broken.select('mobile')).not.toThrow();
    expect(broken.snapshot()).toBe('mobile');
  });

  it('is one store for a whole workbench, and a test may bring its own', () => {
    const di = new DiContainer();
    const made = ensureViewportPreset(di);
    expect(ensureViewportPreset(di)).toBe(made);
    expect(di.hasByToken(VIEWPORT_PRESET_TOKEN)).toBe(true);
    const own = new ViewportPresetStore(memoryStorage({ [VIEWPORT_STORAGE_KEY]: 'mobile' }));
    const other = new DiContainer();
    other.registerValueOfToken(VIEWPORT_PRESET_TOKEN, own);
    expect(ensureViewportPreset(other)).toBe(own);
  });
});

describe('a measurement against the frame it was taken on', () => {
  const frame = { width: 390, height: 824 };

  it('fits the frame it describes, give or take the pixel layout rounding may differ by', () => {
    expect(frameFits({ width: 390, height: 824 }, frame)).toBe(true);
    expect(frameFits({ width: 391, height: 823 }, frame)).toBe(true);
  });

  it('does not fit a frame of another viewport preset', () => {
    expect(frameFits({ width: 1081, height: 824 }, frame)).toBe(false);
    expect(frameFits({ width: 390, height: 600 }, frame)).toBe(false);
    expect(frameFits({ width: 768, height: 823 }, frame)).toBe(false);
  });

  it('is never held against a frame that is not laid out: a test DOM, or a canvas folded away', () => {
    expect(frameFits({ width: 1081, height: 824 }, null)).toBe(true);
    expect(frameFits({ width: 1081, height: 824 }, { width: 0, height: 0 })).toBe(true);
  });

  it('is not news when the frame has the box it already had', () => {
    const kept = { width: 390, height: 824 };
    expect(keepFrameSize(kept, { width: 390, height: 824 })).toBe(kept);
    expect(keepFrameSize(kept, { width: 391, height: 824 })).not.toBe(kept);
    expect(keepFrameSize(null, kept)).toBe(kept);
  });
});
