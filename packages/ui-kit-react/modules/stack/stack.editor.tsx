import { defineEditorModule } from '@distrojs/react';
import { DefaultPreviewComponent } from '@distrojs/react/tree';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IStackSettings } from './stackCommon';

const SELECT_CLASSES
  = 'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-3 dui:text-sm';

function Select<T extends string>({ field, value, options, onPick }: {
  field: string;
  value: T;
  options: readonly T[];
  onPick: (v: T) => void;
}) {
  return (
    <select className={SELECT_CLASSES}
            data-field={field}
            value={value}
            onChange={(e) => onPick(e.target.value as T)}>
      {options.map((o) => <option key={o}
                                  value={o}>{o}</option>)}
    </select>
  );
}

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  PreviewComponent: DefaultPreviewComponent,
  Component() {
    const { draft, update } = useSettingsDraft<IStackSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Direction</Text>
        <Select field="direction"
                value={draft.direction}
                options={['vertical', 'horizontal'] as const}
                onPick={(direction) => update({ direction })} />
        <Text size="sm">Gap</Text>
        <Select field="gap"
                value={draft.gap}
                options={['none', 'sm', 'md', 'lg'] as const}
                onPick={(gap) => update({ gap })} />
        <Text size="sm">Alignment</Text>
        <Select field="align"
                value={draft.align}
                options={['start', 'center', 'end', 'stretch'] as const}
                onPick={(align) => update({ align })} />
      </div>
    );
  },
});
