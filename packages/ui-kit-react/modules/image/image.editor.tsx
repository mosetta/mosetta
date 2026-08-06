import { defineEditorModule } from '@distrojs/react';
import { DefaultPreviewComponent } from '@distrojs/react/tree';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IImageSettings } from './imageCommon';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  PreviewComponent: DefaultPreviewComponent,
  Component() {
    const { draft, update } = useSettingsDraft<IImageSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Image URL</Text>
        <Input value={draft.src}
               data-field="src"
               onChange={(e) => update({ src: e.target.value })} />
        <Text size="sm">Alt text</Text>
        <Input value={draft.alt}
               data-field="alt"
               onChange={(e) => update({ alt: e.target.value })} />
        <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
          <input type="checkbox"
                 data-field="rounded"
                 checked={draft.rounded}
                 onChange={(e) => update({ rounded: e.target.checked })} />
          Rounded corners
        </label>
      </div>
    );
  },
});
