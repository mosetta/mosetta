// The settings' tabs: the editor's catalog, a section's name read into it, the author's last pick.
import { describe, expect, it } from 'vitest';
import { SettingsTabCatalog } from '../tiles/canvas/settingsTabs';

const memory = (): Storage => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) } as unknown as Storage;
};

describe('settings tabs', () => {
  it('unnamed is main; a name the catalog lacks is other', () => {
    expect(SettingsTabCatalog.catalogTabOf(null)).toBe('main');
    expect(SettingsTabCatalog.catalogTabOf('styles')).toBe('styles');
    expect(SettingsTabCatalog.catalogTabOf('seo')).toBe('other');
  });

  it('the last pick where the block has it, the first tab where it does not', () => {
    expect(SettingsTabCatalog.shownTab(['main', 'styles', 'other'], 'styles')).toBe('styles');
    expect(SettingsTabCatalog.shownTab(['main', 'other'], 'styles')).toBe('main');
    expect(SettingsTabCatalog.shownTab([], 'other')).toBe('main');
  });

  it('the pick is remembered, and a storage that throws forgets it quietly', () => {
    const storage = memory();
    SettingsTabCatalog.writeSettingsTab(storage, 'other');
    expect(SettingsTabCatalog.readSettingsTab(storage)).toBe('other');
    const blocked = (): never => {
      throw new Error('blocked');
    };
    const broken = { getItem: blocked, setItem: blocked } as unknown as Storage;
    expect(() => SettingsTabCatalog.writeSettingsTab(broken, 'styles')).not.toThrow();
    expect(SettingsTabCatalog.readSettingsTab(broken)).toBe('main');
    expect(SettingsTabCatalog.readSettingsTab(null)).toBe('main');
  });
});
