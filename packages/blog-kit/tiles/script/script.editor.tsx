/**
 * @topic In the editor
 *
 * The tag is never written in the editor's preview — the analytics would count every keystroke
 * as a visit. The preview shows a grey line with the address instead ("script · https://…"), or
 * "set an https:// address" while the address is empty or not `https://`. A visitor sees no such
 * line: on a published page the block draws nothing.
 */

import { defineEditorSide } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, Input } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IScriptSettings } from './scriptCommon';

export default defineEditorSide({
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
