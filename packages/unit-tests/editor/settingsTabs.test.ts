// The settings' tabs: the editor's catalog, a section's name read into it, the author's last pick.
import { describe, expect, it } from 'vitest';
import { catalogTabOf, readSettingsTab, shownTab, writeSettingsTab } from '../../editor/modules/canvas/settingsTabs';

const memory = (): Storage => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) } as unknown as Storage;
};

describe('settings tabs', () => {
  it('unnamed is main; a name the catalog lacks is other', () => {
    expect(catalogTabOf(null)).toBe('main');
    expect(catalogTabOf('styles')).toBe('styles');
    expect(catalogTabOf('seo')).toBe('other');
  });

  it('the last pick where the block has it, the first tab where it does not', () => {
    expect(shownTab(['main', 'styles', 'other'], 'styles')).toBe('styles');
    expect(shownTab(['main', 'other'], 'styles')).toBe('main');
    expect(shownTab([], 'other')).toBe('main');
  });

  it('the pick is remembered, and a storage that throws forgets it quietly', () => {
    const storage = memory();
    writeSettingsTab(storage, 'other');
    expect(readSettingsTab(storage)).toBe('other');
    const blocked = (): never => {
      throw new Error('blocked');
    };
    const broken = { getItem: blocked, setItem: blocked } as unknown as Storage;
    expect(() => writeSettingsTab(broken, 'styles')).not.toThrow();
    expect(readSettingsTab(broken)).toBe('main');
    expect(readSettingsTab(null)).toBe('main');
  });
});
