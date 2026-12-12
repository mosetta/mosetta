import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, Input, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IPlannedSettings, PLANNED_PARTS } from './plannedCommon';

/** siblings of the SAME distribution at the SAME version — a preview tree names full references */
const UI = (name: string) => `@mosetta/ui-kit-react@0.0.1/${name}`;

export default defineEditorSide<IPlannedSettings>({
  // an empty title says nothing — the specimen stands for a cart
  preview: {
    children: [{ id: 'planned', reference: UI('planned'), settings: { title: 'Shopping cart', note: 'needs a payment provider connected', size: 'section' }, children: [] }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'A section', settings: { title: 'Customer reviews', note: 'waits for the first reviews to be collected', size: 'section' } },
    { name: 'A whole page', settings: { title: 'Checkout', note: 'needs a payment provider connected', size: 'page' } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IPlannedSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">Stands for a part still to be built: the editor shows construction tape, visitors see “Coming soon”.</Text>
        <FormLabel>What will be here</FormLabel>
        <Input value={draft.title}
               data-field="title"
               placeholder="Shopping cart"
               onChange={(e) => update({ title: e.target.value })} />
        <FormLabel>What it waits for (only editors see it)</FormLabel>
        <Input value={draft.note}
               data-field="note"
               placeholder="needs a payment provider connected"
               onChange={(e) => update({ note: e.target.value })} />
        <FormLabel>Stands for</FormLabel>
        <select className={editorForm.select}
                data-field="size"
                value={draft.size}
                onChange={(e) => update({ size: e.target.value === 'page' ? 'page' : 'section' })}>
          <option value="section">a part of the page</option>
          <option value="page">the whole page</option>
        </select>
        <StylerForm variables={themeVariables}
                    parts={PLANNED_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
