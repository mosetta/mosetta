import { defineEditorModule } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, FormLabel, Input } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IScriptSettings } from './scriptCommon';

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IScriptSettings>();
    return (
      <div className="dui-root">
        <FormLabel>Script address (https)</FormLabel>
        <Input value={draft.src}
               data-field="src"
               placeholder="https://datafa.st/js/script.js"
               onChange={(e) => update({ src: e.target.value })} />
        <FormLabel>Attributes, one per line</FormLabel>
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
