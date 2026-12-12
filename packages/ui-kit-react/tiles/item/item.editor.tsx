import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { FormLabel, InlineField, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import '@mosetta/ui/inline-field.css';
import { IItemSettings, ITEM_PARTS } from './itemCommon';

export default defineEditorSide({
  // an item on its own is a bullet without a list — the specimen wraps it in one
  preview: {
    children: [{
      id: 'item-list',
      reference: '@mosetta/ui-kit-react@0.0.1/list',
      settings: { ordered: false },
      children: [{ id: 'item', reference: '@mosetta/ui-kit-react@0.0.1/item', settings: { text: 'List item' }, children: [] }],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IItemSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Text</FormLabel>
        <InlineField value={draft.text}
                     minRows={3}
                     data-field="text"
                     focusOnMount
                     onValueChange={(text) => update({ text })} />
        <StylerForm variables={themeVariables}
                    parts={ITEM_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
