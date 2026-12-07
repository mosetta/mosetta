import { describe, expect, it } from 'vitest';
import { SelectModel } from '../../ui/src/selectModel';
import { findNativeSelectViolations } from '../../../tools/lint/checkNoNativeSelect.mjs';

const SAMPLE_OPTIONS = [
  { value: 'en', label: 'English', description: 'Default language' },
  { value: 'es', label: 'Spanish', description: 'Español' },
  { value: 'de', label: 'German', disabled: true },
  { value: 'ru', label: 'Russian', description: 'Русский' },
] as const;

describe('SelectModel', () => {
  it('filters options by label, value, and description (case-insensitive)', () => {
    expect(SelectModel.filterOptions(SAMPLE_OPTIONS, '').length).toBe(4);
    expect(SelectModel.filterOptions(SAMPLE_OPTIONS, 'span').map((o) => o.value)).toEqual(['es']);
    expect(SelectModel.filterOptions(SAMPLE_OPTIONS, 'ru').map((o) => o.value)).toEqual(['ru']);
    expect(SelectModel.filterOptions(SAMPLE_OPTIONS, 'default').map((o) => o.value)).toEqual(['en']);
    expect(SelectModel.filterOptions(SAMPLE_OPTIONS, 'nomatch')).toEqual([]);
  });

  it('skips disabled options during keyboard navigation and typeahead', () => {
    expect(SelectModel.firstEnabledIndex(SAMPLE_OPTIONS)).toBe(0);
    expect(SelectModel.lastEnabledIndex(SAMPLE_OPTIONS)).toBe(3);
    expect(SelectModel.nextEnabledIndex(SAMPLE_OPTIONS, 1, 1)).toBe(3);
    expect(SelectModel.nextEnabledIndex(SAMPLE_OPTIONS, 3, -1)).toBe(1);
    expect(SelectModel.findTypeaheadIndex(SAMPLE_OPTIONS, 'g', 0)).toBe(-1);
    expect(SelectModel.findTypeaheadIndex(SAMPLE_OPTIONS, 'r', 0)).toBe(3);
    expect(SelectModel.findTypeaheadIndex(SAMPLE_OPTIONS, 's', 0)).toBe(1);
  });

  it('flips menu upward near viewport bottom and clamps horizontally on narrow screens', () => {
    const below = SelectModel.computeMenuPosition(
      { top: 100, bottom: 132, left: 40, width: 200 },
      { width: 1280, height: 800 },
    );
    expect(below.placement).toBe('bottom');
    expect(below.top).toBe(136);
    expect(below.left).toBe(40);

    const flipped = SelectModel.computeMenuPosition(
      { top: 720, bottom: 752, left: 300, width: 180 },
      { width: 360, height: 800 },
    );
    expect(flipped.placement).toBe('top');
    expect(flipped.left + flipped.minWidth).toBeLessThanOrEqual(360);
  });
});

describe('tools/lint/checkNoNativeSelect', () => {
  it('flags native <select> tags in first-party UI files', () => {
    const violations = findNativeSelectViolations(
      'export function Form() {\n  return <select value="a"><option value="a">A</option></select>;\n}\n',
      'packages/editor/tiles/sample.tsx',
    );
    expect(violations).toHaveLength(1);
    expect(violations[0].line).toBe(2);
  });

  it('allows documented mosetta-allow-native-select escape hatch and ignores Select component', () => {
    const allowed = findNativeSelectViolations(
      '// mosetta-allow-native-select: browser file-picker interop\nconst el = <select />;\n',
      'packages/editor/tiles/sample.tsx',
    );
    expect(allowed).toHaveLength(0);

    const custom = findNativeSelectViolations(
      'export function Form() { return <Select options={[]} value="" onChange={() => {}} />; }\n',
      'packages/editor/tiles/sample.tsx',
    );
    expect(custom).toHaveLength(0);
  });
});
