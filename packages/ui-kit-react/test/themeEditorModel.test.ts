import { describe, expect, it } from 'vitest';
import { defaultThemeSettings } from '@mosetta/core/internal';
import { ThemeEditorModel } from '../tiles/theme/themeEditorModel';

describe('ThemeEditorModel', () => {
  it('normalizes slugs and finds free sequential names', () => {
    expect(ThemeEditorModel.slug('Brand Blue!')).toBe('brand-blue');
    expect(ThemeEditorModel.slug('123 Leading Digits')).toBe('leading-digits');
    expect(ThemeEditorModel.slug('---')).toBe('');

    expect(ThemeEditorModel.freeName('theme', ['light', 'dark'])).toBe('theme');
    expect(ThemeEditorModel.freeName('theme', ['theme', 'theme-2'])).toBe('theme-3');
    expect(ThemeEditorModel.freeName('', [])).toBe('item');
  });

  it('adds and removes themes, reassigning defaultTheme and protecting the last theme', () => {
    const initial = defaultThemeSettings();
    const added = ThemeEditorModel.addTheme(initial.themes, initial.themes[0]);
    expect(added.themes).toHaveLength(initial.themes.length + 1);
    expect(added.id).toBe('theme');

    // Removing the default theme switches defaultTheme to the first remaining theme.
    const removed = ThemeEditorModel.removeTheme(initial, initial.defaultTheme);
    expect(removed).not.toBeNull();
    expect(removed!.patch.defaultTheme).toBe(removed!.nextPicked);

    // Cannot remove the last remaining theme.
    const single = { ...initial, themes: [initial.themes[0]], defaultTheme: initial.themes[0].id };
    expect(ThemeEditorModel.removeTheme(single, single.themes[0].id)).toBeNull();
  });

  it('keeps role keys stable when renamed, and migrates custom variable keys across all themes', () => {
    const base = defaultThemeSettings();
    const withCustomVars = ThemeEditorModel.addVariable(base.variables);
    const customVar = withCustomVars[withCustomVars.length - 1];
    expect(customVar.key).toBe('custom');

    const withValues = {
      ...base,
      variables: withCustomVars,
      themes: ThemeEditorModel.setThemeValue(base.themes, base.themes[0].id, { key: 'custom', value: '#ff0000' }),
    };

    // Role key rename updates label only, keeping key intact.
    const primaryRole = withValues.variables.find((v) => v.key === 'primary')!;
    expect(ThemeEditorModel.isRoleKey('primary')).toBe(true);
    const rolePatch = ThemeEditorModel.renameVariable(withValues, primaryRole, 'Brand');
    expect(rolePatch.themes).toBeUndefined();
    expect(rolePatch.variables!.find((v) => v.key === 'primary')?.label).toBe('Brand');

    // Custom key rename updates key and migrates theme values.
    const customPatch = ThemeEditorModel.renameVariable(withValues, customVar, 'Hero Accent');
    expect(customPatch.variables!.some((v) => v.key === 'hero-accent' && v.label === 'Hero Accent')).toBe(true);
    expect(customPatch.themes![0].values['hero-accent']).toBe('#ff0000');
    expect(customPatch.themes![0].values['custom']).toBeUndefined();

    // Removing a variable deletes it from variables and every theme's values.
    const updated = { ...withValues, ...customPatch };
    const removedPatch = ThemeEditorModel.removeVariable(updated, 'hero-accent');
    expect(removedPatch.variables!.some((v) => v.key === 'hero-accent')).toBe(false);
    expect(removedPatch.themes![0].values['hero-accent']).toBeUndefined();
  });
});
