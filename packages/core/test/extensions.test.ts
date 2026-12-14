import { describe, expect, it } from 'vitest';
import {
  isValidExtensionName,
  parseDefinesSlots,
  parseExtendsSlot,
  parseExtensionPoints,
} from '../src/models/extensions';

describe('cross-palette extension metadata helpers', () => {
  it('validates namespaced extension slot and point names', () => {
    expect(isValidExtensionName('workbench.home.banners')).toBe(true);
    expect(isValidExtensionName('mosetta.entity-badges')).toBe(true);
    expect(isValidExtensionName('shop.v2.product-card')).toBe(true);

    expect(isValidExtensionName('noboundary')).toBe(false);
    expect(isValidExtensionName('Upper.Case')).toBe(false);
    expect(isValidExtensionName('.leading.dot')).toBe(false);
    expect(isValidExtensionName('trailing.dot.')).toBe(false);
    expect(isValidExtensionName('double..dot')).toBe(false);
    expect(isValidExtensionName('a.' + 'b'.repeat(130))).toBe(false);
    expect(isValidExtensionName(null)).toBe(false);
  });

  it('parses and deduplicates definesSlots', () => {
    expect(parseDefinesSlots(['workbench.home.banners', 'workbench.home.banners', 'workbench.home.widgets']))
      .toEqual(['workbench.home.banners', 'workbench.home.widgets']);
    expect(parseDefinesSlots(['bad'])).toBeNull();
    expect(parseDefinesSlots('workbench.home.banners')).toBeNull();
  });

  it('parses extendsSlot with optional finite numeric order', () => {
    expect(parseExtendsSlot({ target: 'workbench.home.banners' })).toEqual({ target: 'workbench.home.banners' });
    expect(parseExtendsSlot({ target: 'workbench.home.banners', order: 10 }))
      .toEqual({ target: 'workbench.home.banners', order: 10 });
    expect(parseExtendsSlot({ target: 'invalid' })).toBeNull();
    expect(parseExtendsSlot({ target: 'workbench.home.banners', order: Number.NaN })).toBeNull();
    expect(parseExtendsSlot({ target: 'workbench.home.banners', order: '10' })).toBeNull();
    expect(parseExtendsSlot(null)).toBeNull();
  });

  it('parses provides from a single string or string array', () => {
    expect(parseExtensionPoints('mosetta.entity-badges')).toEqual(['mosetta.entity-badges']);
    expect(parseExtensionPoints(['mosetta.entity-badges', 'mosetta.entity-badges', 'shop.stock']))
      .toEqual(['mosetta.entity-badges', 'shop.stock']);
    expect(parseExtensionPoints('invalid')).toBeNull();
    expect(parseExtensionPoints(['mosetta.entity-badges', 'bad'])).toBeNull();
  });
});
