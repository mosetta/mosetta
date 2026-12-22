import { useCallback, useEffect, useState } from 'react';
import { mediaIssue, mediaKindOf, parseMediaReference } from '@mosetta/content/media';
import type { TMediaKind } from '@mosetta/content/media';
import type { IMediaUpload } from '@mosetta/react/editor';
import {
  FULL_CROP,
  computeFileSha256,
  cropImageFile,
  croppedPixelDimensions,
  generateWebpThumbnail,
  readMediaDimensions,
} from './mediaImageProcessor';
import type { ICropRect, IMediaFileDimensions, TCropPresetId } from './mediaImageProcessor';
import { MediaCatalog, MediaLibraryClient } from './mediaModel';
import type { IMediaItem } from './mediaModel';

const AI_AUTO_STORAGE_KEY = 'mosetta:media-ai-auto-describe';

export interface IPerformUploadParams {
  readonly file: File;
  readonly cropRect: ICropRect;
  readonly dims: IMediaFileDimensions | null;
  readonly title: string;
  readonly description: string;
  readonly uploader: IMediaUpload;
  readonly onProgress: (value: number) => void;
}

export function readAutoPref(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(AI_AUTO_STORAGE_KEY) === '1';
  } catch {
    // safe: ignore storage privacy denials and default auto-describe off
    return false;
  }
}

export function writeAutoPref(enabled: boolean): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(AI_AUTO_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // safe: ignore storage quota/privacy denials
  }
}

export async function performUpload(params: IPerformUploadParams): Promise<{
  readonly reference: string;
  readonly item: IMediaItem | null;
}> {
  const { file, cropRect, dims, title, description, uploader, onProgress } = params;
  const cleanTitle = title.trim() || MediaCatalog.titleFromFilename(file.name);
  const isImage = mediaKindOf(file.type) === 'image';
  const finalFile = await cropImageFile(file, cropRect, dims);
  const finalDims = dims ? croppedPixelDimensions(dims, cropRect) : null;
  const thumb = isImage ? await generateWebpThumbnail(finalFile) : null;
  const reference = await uploader.upload(finalFile, onProgress);
  const target = parseMediaReference(reference);
  let savedItem: IMediaItem | null = null;
  if (target) {
    try {
      savedItem = await MediaLibraryClient.saveMeta(target, {
        title: cleanTitle,
        description: description.trim(),
        ...(finalDims ? { width: finalDims.width, height: finalDims.height } : {}),
        ...(dims?.durationMs !== undefined ? { durationMs: dims.durationMs } : {}),
      }, thumb?.base64 ?? null);
    } catch {
      // safe: original upload already succeeded
    }
  }
  return { reference, item: savedItem };
}

export function usePasteListener(open: boolean, busy: boolean, onFile: (file: File) => void): void {
  useEffect(() => {
    if (!open) return undefined;
    function onPaste(event: ClipboardEvent): void {
      if (busy) return;
      for (const item of event.clipboardData?.items ?? []) {
        if (item.kind !== 'file') continue;
        const pasted = item.getAsFile();
        if (pasted && mediaKindOf(pasted.type)) {
          event.preventDefault();
          onFile(pasted);
          return;
        }
      }
    }
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open, busy, onFile]);
}

function useAiDescribeAction(
  open: boolean,
  onResult: (title: string | undefined, description: string | undefined) => void,
) {
  const [aiAvailable, setAiAvailable] = useState(false);
  const [aiAuto, setAiAuto] = useState<boolean>(readAutoPref);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNotice, setAiNotice] = useState('');

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    void MediaLibraryClient.aiAvailable(controller.signal).then((ok) => {
      if (!controller.signal.aborted) setAiAvailable(ok);
    });
    return () => controller.abort();
  }, [open]);

  const runAiDescribe = useCallback(async (
    targetFile: File,
    currentRect: ICropRect,
    currentDims: IMediaFileDimensions | null,
  ): Promise<void> => {
    if (mediaKindOf(targetFile.type) !== 'image') return;
    setAiBusy(true);
    setAiNotice('');
    try {
      const prepared = await cropImageFile(targetFile, currentRect, currentDims);
      const thumb = await generateWebpThumbnail(prepared);
      const dataUrl = thumb?.dataUrl ?? 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
      const result = await MediaLibraryClient.describeWithAi(dataUrl, targetFile.name);
      if (!result.available) {
        setAiAvailable(false);
        return;
      }
      if (result.error) {
        setAiNotice(result.error);
        return;
      }
      onResult(result.title, result.description);
    } finally {
      setAiBusy(false);
    }
  }, [onResult]);

  return { aiAvailable, aiAuto, setAiAuto, aiBusy, aiNotice, setAiNotice, runAiDescribe };
}

export interface IUploadModalState {
  readonly file: File | null;
  readonly previewUrl: string | null;
  readonly dims: IMediaFileDimensions | null;
  readonly preset: TCropPresetId;
  readonly setPreset: (preset: TCropPresetId) => void;
  readonly cropRect: ICropRect;
  readonly setCropRect: (rect: ICropRect) => void;
  readonly title: string;
  readonly setTitle: (value: string) => void;
  readonly description: string;
  readonly setDescription: (value: string) => void;
  readonly duplicate: IMediaItem | null;
  readonly ignoreDuplicate: boolean;
  readonly setIgnoreDuplicate: (value: boolean) => void;
  readonly problem: string;
  readonly setProblem: (value: string) => void;
  readonly aiAvailable: boolean;
  readonly aiAuto: boolean;
  readonly setAiAuto: (value: boolean) => void;
  readonly aiBusy: boolean;
  readonly aiNotice: string;
  readonly runAiDescribe: (file: File, rect: ICropRect, dims: IMediaFileDimensions | null) => Promise<void>;
  readonly selectFile: (file: File) => void;
}

export function useUploadModalState(open: boolean, kind: TMediaKind | undefined): IUploadModalState {
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [dims, setDims] = useState<IMediaFileDimensions | null>(null);
  const [preset, setPreset] = useState<TCropPresetId>('original');
  const [cropRect, setCropRect] = useState<ICropRect>(FULL_CROP);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [duplicate, setDuplicate] = useState<IMediaItem | null>(null);
  const [ignoreDuplicate, setIgnoreDuplicate] = useState(false);
  const [problem, setProblem] = useState('');

  const applyAiResult = useCallback((nextTitle: string | undefined, nextDesc: string | undefined): void => {
    if (nextTitle) setTitle(nextTitle);
    if (nextDesc) setDescription(nextDesc);
  }, []);
  const ai = useAiDescribeAction(open, applyAiResult);

  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const selectFile = useCallback((nextFile: File): void => {
    const typeIssue = mediaIssue(nextFile.type, nextFile.size);
    if (typeIssue) {
      setProblem(typeIssue);
      return;
    }
    if (kind && mediaKindOf(nextFile.type) !== kind) {
      setProblem(`Choose a file of type ${kind}.`);
      return;
    }
    setProblem('');
    ai.setAiNotice('');
    setDuplicate(null);
    setIgnoreDuplicate(false);
    setPreset('original');
    setCropRect(FULL_CROP);
    setFile(nextFile);
    setTitle(MediaCatalog.titleFromFilename(nextFile.name));
    setDescription('');
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return typeof URL.createObjectURL === 'function' ? URL.createObjectURL(nextFile) : null;
    });
    void readMediaDimensions(nextFile).then((measured) => {
      setDims(measured);
      if (ai.aiAvailable && ai.aiAuto && mediaKindOf(nextFile.type) === 'image') {
        void ai.runAiDescribe(nextFile, FULL_CROP, measured);
      }
    });
    void computeFileSha256(nextFile)
      .then((sha256) => (sha256 ? MediaLibraryClient.checkDuplicate(sha256) : null))
      .then((found) => setDuplicate(found));
  }, [kind, ai]);

  return {
    file, previewUrl, dims, preset, setPreset, cropRect, setCropRect,
    title, setTitle, description, setDescription, duplicate, ignoreDuplicate, setIgnoreDuplicate,
    problem, setProblem,
    aiAvailable: ai.aiAvailable, aiAuto: ai.aiAuto, setAiAuto: ai.setAiAuto,
    aiBusy: ai.aiBusy, aiNotice: ai.aiNotice, runAiDescribe: ai.runAiDescribe, selectFile,
  };
}
