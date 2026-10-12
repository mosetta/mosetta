import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, FormLabel, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IStackSettings, STACK_PARTS } from './stackCommon';

function Select<T extends string>({ field, value, options, onPick }: {
  field: string;
  value: T;
  options: readonly T[];
  onPick: (v: T) => void;
}) {
  return (
    <select className={editorForm.select}
            data-field={field}
            value={value}
            onChange={(e) => onPick(e.target.value as T)}>
      {options.map((o) => <option key={o}
                                  value={o}>{o}</option>)}
    </select>
  );
}

/** a sibling of the SAME distribution at the SAME version — a preview tree names full references */
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';

const line = (id: string, text: string) => ({
  id,
  reference: TEXT,
  settings: { text, tone: 'default', size: 'default' },
  children: [],
});

export default defineEditorModule<IStackSettings>({
  // an empty stack renders as nothing — the specimen shows the default layout doing its job
  preview: {
    children: [{
      id: 'stack',
      reference: '_ns_mosetta-ui_t_component_n_stack_v_0_0_1',
      settings: { direction: 'vertical', gap: 'md', align: 'stretch' },
      children: [
        line('stack-1', 'The stack lays out its children.'),
        line('stack-2', 'Vertical by default,'),
        line('stack-3', 'with a medium gap between them.'),
      ],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Horizontal', settings: { direction: 'horizontal' } },
    { name: 'Centered', settings: { align: 'center' } },
    { name: 'Tight', description: 'A small gap', settings: { gap: 'sm' } },
    { name: 'No gap', settings: { gap: 'none' } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IStackSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Direction</FormLabel>
        <Select field="direction"
                value={draft.direction}
                options={['vertical', 'horizontal'] as const}
                onPick={(direction) => update({ direction })} />
        <FormLabel>Gap</FormLabel>
        <Select field="gap"
                value={draft.gap}
                options={['none', 'sm', 'md', 'lg'] as const}
                onPick={(gap) => update({ gap })} />
        <FormLabel>Alignment</FormLabel>
        <Select field="align"
                value={draft.align}
                options={['start', 'center', 'end', 'stretch'] as const}
                onPick={(align) => update({ align })} />
        <StylerForm variables={themeVariables}
                    parts={STACK_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
