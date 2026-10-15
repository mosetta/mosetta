// What does not fit, where it is edited: an issue finds the form's field it is about (the field of
// its path, or of a part of it), and a setting the block does not have can be taken out — by a
// patch of the top key it lies under.
import { describe, expect, it } from 'vitest';
import { fieldOfIssue, removalPatch } from '../../editor/modules/content/settingsIssues';

describe('the settings form\'s issues', () => {
  it('an issue belongs to the field of its path, or of the nearest part of it', () => {
    const fields = ['text', 'level', 'values', 'theme.label'];
    expect(fieldOfIssue('level', fields)).toBe('level');
    expect(fieldOfIssue('values.t51.ru', fields)).toBe('values');
    expect(fieldOfIssue('theme.label', fields)).toBe('theme.label');
    expect(fieldOfIssue('styles.root.base.colour', fields), 'styles have no field of the form').toBeNull();
    expect(fieldOfIssue('textual', fields), 'a name only alike is not its field').toBeNull();
  });

  it('a setting taken out: the top key gone, or rebuilt without what lies deeper', () => {
    const settings = { text: 'Hi', badge: 'new', styles: { root: { base: { colour: 'red', color: 'blue' } }, label: {} } };
    expect(removalPatch(settings, 'badge')).toEqual({ badge: undefined });
    expect(removalPatch(settings, 'styles.label')).toEqual({ styles: { root: { base: { colour: 'red', color: 'blue' } } } });
    expect(removalPatch(settings, 'styles.root.base.colour')).toEqual({ styles: { label: {}, root: { base: { color: 'blue' } } } });
    expect(removalPatch(settings, 'styles.nothing.here'), 'nothing there: left as it is').toEqual({ styles: settings.styles });
  });
});
