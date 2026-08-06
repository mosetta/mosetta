// Settings form facet (node-settings model): reads/writes the inspector host's draft via
// useSettingsDraft — never touches the content API itself.
import { defineEditorModule } from '@distrojs/react';
import { DefaultPreviewComponent } from '@distrojs/react/tree';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IHeadingSettings } from './headingCommon';

const LEVELS = [1, 2, 3, 4] as const;
const SELECT_CLASSES
  = 'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-3 dui:text-sm';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  PreviewComponent: DefaultPreviewComponent,
  Component() {
    const { draft, update } = useSettingsDraft<IHeadingSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Text</Text>
        <Input value={draft.text}
               data-field="text"
               onChange={(e) => update({ text: e.target.value })} />
        <Text size="sm">Level</Text>
        <select className={SELECT_CLASSES}
                data-field="level"
                value={draft.level}
                onChange={(e) => update({ level: Number(e.target.value) as IHeadingSettings['level'] })}>
          {LEVELS.map((l) => <option key={l}
                                     value={l}>H{l}</option>)}
        </select>
      </div>
    );
  },
});
