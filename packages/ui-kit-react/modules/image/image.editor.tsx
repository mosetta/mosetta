import { defineEditorModule } from '@distrojs/react';
import { useMediaUpload, useSettingsDraft } from '@distrojs/react';
import { useRef, useState } from 'react';
import { editorForm, Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IImageSettings } from './imageCommon';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IImageSettings>();
    const uploader = useMediaUpload();
    const fileInput = useRef<HTMLInputElement>(null);
    const [status, setStatus] = useState<string | null>(null);
    const onPicked = async (file: File | undefined) => {
      if (!file || !uploader) return;
      setStatus('Uploading…');
      try {
        const url = await uploader.upload(file, (fraction) => setStatus(`Uploading… ${Math.round(fraction * 100)}%`));
        update({ src: url, alt: draft.alt || file.name.replace(/\.[^.]*$/, '') });
        setStatus(null);
      } catch (e) {
        setStatus((e as Error).message);
      }
    };
    return (
      <div className="dui-root">
        {uploader && (
          <div className={editorForm.row}>
            <input ref={fileInput}
                   type="file"
                   accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
                   data-field="upload"
                   className={editorForm.hidden}
                   onChange={(e) => void onPicked(e.target.files?.[0])} />
            <button type="button"
                    className={editorForm.button}
                    data-action="upload-image"
                    onClick={() => fileInput.current?.click()}>
              Upload a picture
            </button>
            {status && <Text size="sm"
                             tone="muted"
                             data-upload-status>{status}</Text>}
          </div>
        )}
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
