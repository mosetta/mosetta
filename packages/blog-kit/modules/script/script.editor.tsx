import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react';
import { editorForm, Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IScriptSettings } from './scriptCommon';

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IScriptSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Script address (https)</Text>
        <Input value={draft.src}
               data-field="src"
               placeholder="https://datafa.st/js/script.js"
               onChange={(e) => update({ src: e.target.value })} />
        <Text size="sm">Attributes, one per line</Text>
        <textarea className={editorForm.field}
                  data-field="attributes"
                  rows={3}
                  placeholder={'data-website-id=…\ndata-domain=…'}
                  value={draft.attributes}
                  onChange={(e) => update({ attributes: e.target.value })} />
      </div>
    );
  },
});
