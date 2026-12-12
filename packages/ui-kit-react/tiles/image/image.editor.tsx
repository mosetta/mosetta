import { Errors } from '@mosetta/core';
import { defineEditorSide, useMediaUpload, useSettingsDraft, useThemeVariables } from '@mosetta/react/editor';
import { useRef, useState } from 'react';
import { editorForm, FormLabel, Input, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IImageSettings, IMAGE_PARTS } from './imageCommon';

export default defineEditorSide<IImageSettings>({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Square corners', settings: { rounded: false } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IImageSettings>();
    const themeVariables = useThemeVariables();
    const uploader = useMediaUpload();
    const fileInput = useRef<HTMLInputElement>(null);
    const src = typeof draft.src === 'string' ? draft.src : '';
    const alt = typeof draft.alt === 'string' ? draft.alt : '';
    const localPreview = src ? uploader?.preview?.(src) : undefined;
    const [status, setStatus] = useState<string | null>(null);
    const onPicked = async (file: File | undefined) => {
      if (!file || !uploader) return;
      setStatus('Uploading…');
      try {
        const url = await uploader.upload(file, (fraction) => setStatus(`Uploading… ${Math.round(fraction * 100)}%`));
        update({ src: url, alt: alt || file.name.replace(/\.[^.]*$/, '') });
        setStatus(null);
      } catch (e) {
        setStatus(Errors.toError(e).message);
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
        {localPreview && <img src={localPreview}
                              alt="Local uploaded file preview"
                              style={{ maxWidth: '100%' }} />}
        {uploader?.publish && src.startsWith('/__mosetta__/media/resource/') && <button type="button"
                                                                                        className={editorForm.button}
                                                                                        onClick={() => {
                                                                                          void uploader.publish!(src).then(() => setStatus('File published'), (error: unknown) => setStatus(Errors.toError(error).message));
                                                                                        }}>Publish this picture</button>}
        <FormLabel>Image reference or URL</FormLabel>
        <Input value={src}
               data-field="src"
               onChange={(e) => update({ src: e.target.value })} />
        <FormLabel>Alt text</FormLabel>
        <Input value={alt}
               data-field="alt"
               onChange={(e) => update({ alt: e.target.value })} />
        <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
          <input type="checkbox"
                 data-field="rounded"
                 checked={Boolean(draft.rounded)}
                 onChange={(e) => update({ rounded: e.target.checked })} />
          Rounded corners
        </label>
        <StylerForm variables={themeVariables}
                    parts={IMAGE_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
