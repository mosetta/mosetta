import { Errors } from '@mosetta/core';
import { defineEditorSide, useMediaUpload, useSettingsDraft, useThemeVariables } from '@mosetta/react/editor';
import { useRef, useState } from 'react';
import { editorForm, FormLabel, Input, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IVideoSettings, VIDEO_PARTS } from './videoCommon';

const VIDEO_TYPES = 'video/mp4,video/webm';
const IMAGE_TYPES = 'image/png,image/jpeg,image/gif,image/webp,image/avif';

/** one "upload a file" button: the picked file goes up, its public URL comes back */
function UploadButton({ accept, label, action, onUploaded }: { accept: string; label: string; action: string; onUploaded: (url: string, file: File) => void }) {
  const uploader = useMediaUpload();
  const fileInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<string | null>(null);
  if (!uploader) return null;
  const onPicked = async (file: File | undefined) => {
    if (!file) return;
    setStatus('Uploading…');
    try {
      const url = await uploader.upload(file, (fraction) => setStatus(`Uploading… ${Math.round(fraction * 100)}%`));
      onUploaded(url, file);
      setStatus(null);
    } catch (e) {
      setStatus(Errors.toError(e).message);
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };
  return (
    <div className={editorForm.row}>
      <input ref={fileInput}
             type="file"
             accept={accept}
             className={editorForm.hidden}
             onChange={(e) => void onPicked(e.target.files?.[0])} />
      <button type="button"
              className={editorForm.button}
              data-action={action}
              disabled={status !== null && status.startsWith('Uploading')}
              onClick={() => fileInput.current?.click()}>
        {label}
      </button>
      {status && <Text size="sm"
                       tone="muted"
                       data-upload-status>{status}</Text>}
    </div>
  );
}

export default defineEditorSide({
  // the default has no video — the preview would be a dashed box; the form explains itself
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IVideoSettings>();
    const themeVariables = useThemeVariables();
    const uploader = useMediaUpload();
    const [publication, setPublication] = useState<string | null>(null);
    const publish = (reference: string) => {
      void uploader?.publish?.(reference).then(() => setPublication('File published'), (error: unknown) => setPublication(Errors.toError(error).message));
    };
    const src = typeof draft.src === 'string' ? draft.src : '';
    const poster = typeof draft.poster === 'string' ? draft.poster : '';
    const flag = (key: 'controls' | 'autoplay' | 'loop' | 'muted' | 'rounded', label: string) => (
      <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
        <input type="checkbox"
               data-field={key}
               checked={Boolean(draft[key])}
               onChange={(e) => update({ [key]: e.target.checked })} />
        {label}
      </label>
    );
    return (
      <div className="dui-root">
        <UploadButton accept={VIDEO_TYPES}
                      label="Upload a video (mp4, webm — up to 100 MB)"
                      action="upload-video"
                      onUploaded={(url) => update({ src: url })} />
        {src && uploader?.preview?.(src) && <video src={uploader.preview(src)!}
                                                   controls
                                                   preload="metadata"
                                                   style={{ maxWidth: '100%' }} />}
        {uploader?.publish && src.startsWith('/__mosetta__/media/resource/') && <button type="button"
                                                                                        className={editorForm.button}
                                                                                        onClick={() => publish(src)}>Publish this video</button>}
        {publication && <Text size="sm"
                              tone="muted">{publication}</Text>}
        <FormLabel>Video reference or URL</FormLabel>
        <Input value={src}
               data-field="src"
               onChange={(e) => update({ src: e.target.value })} />
        <UploadButton accept={IMAGE_TYPES}
                      label="Upload a poster picture"
                      action="upload-poster"
                      onUploaded={(url) => update({ poster: url })} />
        {uploader?.publish && poster.startsWith('/__mosetta__/media/resource/') && <button type="button"
                                                                                           className={editorForm.button}
                                                                                           onClick={() => publish(poster)}>Publish this poster</button>}
        <FormLabel>Poster reference or URL (shown before it plays)</FormLabel>
        <Input value={poster}
               data-field="poster"
               onChange={(e) => update({ poster: e.target.value })} />
        {flag('controls', 'Show the player controls')}
        {flag('autoplay', 'Start by itself (always muted)')}
        {flag('loop', 'Play in a loop')}
        {flag('muted', 'Muted')}
        {flag('rounded', 'Rounded corners')}
        <StylerForm variables={themeVariables}
                    parts={VIDEO_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
