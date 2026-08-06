import { defineEditorModule } from '@distrojs/react';
import { DefaultPreviewComponent } from '@distrojs/react/tree';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { ITextSettings } from './textCommon';

const SELECT_CLASSES
  = 'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-3 dui:text-sm';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  PreviewComponent: DefaultPreviewComponent,
  Component() {
    const { draft, update } = useSettingsDraft<ITextSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Text</Text>
        <Input value={draft.text}
               data-field="text"
               onChange={(e) => update({ text: e.target.value })} />
        <Text size="sm">Tone</Text>
        <select className={SELECT_CLASSES}
                data-field="tone"
                value={draft.tone}
                onChange={(e) => update({ tone: e.target.value as ITextSettings['tone'] })}>
          {(['default', 'muted', 'destructive'] as const).map((t) => <option key={t}
                                                                             value={t}>{t}</option>)}
        </select>
        <Text size="sm">Size</Text>
        <select className={SELECT_CLASSES}
                data-field="size"
                value={draft.size}
                onChange={(e) => update({ size: e.target.value as ITextSettings['size'] })}>
          {(['sm', 'default', 'lg'] as const).map((s) => <option key={s}
                                                                 value={s}>{s}</option>)}
        </select>
      </div>
    );
  },
});
