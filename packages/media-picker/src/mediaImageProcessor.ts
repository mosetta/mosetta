import { mediaKindOf } from '@mosetta/content/media';
import { mediaDigest } from '@mosetta/content/mediaDigest';
import { MediaPickerRequestError } from './errors';

export const THUMB_MAX_EDGE = 480;
export const THUMB_WEBP_QUALITY = 0.82;

export type TCropPresetId = 'original' | '16:9' | '4:3' | '1:1' | '3:2' | '9:16';

export interface ICropPreset {
  readonly id: TCropPresetId;
  readonly label: string;
  readonly ratio: number | null;
}

export const CROP_PRESETS: readonly ICropPreset[] = [
  { id: 'original', label: 'Original', ratio: null },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
];

/** Normalized crop rectangle with values in [0, 1]. */
export interface ICropRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export const FULL_CROP: ICropRect = { x: 0, y: 0, w: 1, h: 1 };

export interface IMediaFileDimensions {
  readonly width: number;
  readonly height: number;
  readonly durationMs?: number;
}

export interface IGeneratedThumb {
  readonly base64: string;
  readonly dataUrl: string;
}

/** Computes a centered max-area normalized crop rect matching target aspect ratio. */
export function computeAspectCrop(width: number, height: number, ratio: number | null): ICropRect {
  if (!ratio || width <= 0 || height <= 0) return FULL_CROP;
  const natural = width / height;
  if (Math.abs(natural - ratio) < 0.001) return FULL_CROP;
  if (natural > ratio) {
    const w = Math.min(1, (height * ratio) / width);
    return { x: (1 - w) / 2, y: 0, w, h: 1 };
  }
  const h = Math.min(1, (width / ratio) / height);
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

export function isFullCrop(rect: ICropRect): boolean {
  return rect.x < 0.002 && rect.y < 0.002 && rect.w > 0.998 && rect.h > 0.998;
}

export function croppedPixelDimensions(dims: IMediaFileDimensions, rect: ICropRect): { readonly width: number; readonly height: number } {
  return {
    width: Math.max(1, Math.round(dims.width * rect.w)),
    height: Math.max(1, Math.round(dims.height * rect.h)),
  };
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new MediaPickerRequestError('Could not decode image'));
    img.src = url;
  });
}

function loadVideoMetadata(url: string): Promise<IMediaFileDimensions> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () => {
      resolve({
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        ...(Number.isFinite(video.duration) && video.duration >= 0 ? { durationMs: Math.round(video.duration * 1000) } : {}),
      });
    };
    video.onerror = () => reject(new MediaPickerRequestError('Could not decode video metadata'));
    video.src = url;
  });
}

/** Extracts natural width, height, and optional video duration in the browser. */
export async function readMediaDimensions(file: File): Promise<IMediaFileDimensions | null> {
  if (typeof URL.createObjectURL !== 'function') return null;
  const kind = mediaKindOf(file.type);
  if (!kind) return null;
  const url = URL.createObjectURL(file);
  try {
    if (kind === 'image') {
      const img = await loadImageElement(url);
      return img.naturalWidth > 0 && img.naturalHeight > 0
        ? { width: img.naturalWidth, height: img.naturalHeight }
        : null;
    }
    const meta = await loadVideoMetadata(url);
    return meta.width > 0 && meta.height > 0 ? meta : null;
  } catch {
    // safe: headless/jsdom or unsupported codec still uploads original without dimensions
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function blobToBase64(blob: Blob): Promise<IGeneratedThumb> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const comma = dataUrl.indexOf(',');
      if (comma === -1) reject(new MediaPickerRequestError('Malformed data URL'));
      else resolve({ dataUrl, base64: dataUrl.slice(comma + 1) });
    };
    reader.onerror = () => reject(new MediaPickerRequestError('Could not read thumbnail blob'));
    reader.readAsDataURL(blob);
  });
}

async function encodeCanvas(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  type: string,
  quality: number,
): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    return canvas.convertToBlob({ type, quality });
  }
  const el = canvas as HTMLCanvasElement;
  if (typeof el.toBlob !== 'function') return null;
  return new Promise((resolve) => el.toBlob((blob) => resolve(blob), type, quality));
}

function createCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** Crops an image file on Canvas when crop rect is non-trivial; returns original untouched otherwise. */
export async function cropImageFile(file: File, rect: ICropRect, dims: IMediaFileDimensions | null): Promise<File> {
  if (!dims || isFullCrop(rect) || mediaKindOf(file.type) !== 'image' || typeof URL.createObjectURL !== 'function') {
    return file;
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(url);
    const sx = Math.max(0, Math.round(dims.width * rect.x));
    const sy = Math.max(0, Math.round(dims.height * rect.y));
    const sw = Math.max(1, Math.min(dims.width - sx, Math.round(dims.width * rect.w)));
    const sh = Math.max(1, Math.min(dims.height - sy, Math.round(dims.height * rect.h)));
    const canvas = createCanvas(sw, sh);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    const outputType = file.type === 'image/png' || file.type === 'image/webp' ? file.type : 'image/jpeg';
    const blob = await encodeCanvas(canvas, outputType, 0.92);
    if (!blob) return file;
    return new File([blob], file.name, { type: blob.type || outputType, lastModified: Date.now() });
  } catch {
    // safe: fallback to original file if canvas crop is unsupported
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Generates a lightweight ~480px WebP thumbnail in the browser before upload. */
export async function generateWebpThumbnail(file: File, maxEdge = THUMB_MAX_EDGE): Promise<IGeneratedThumb | null> {
  if (mediaKindOf(file.type) !== 'image' || typeof URL.createObjectURL !== 'function') return null;
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(url);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (nw <= 0 || nh <= 0) return null;
    const scale = Math.min(1, maxEdge / Math.max(nw, nh));
    const tw = Math.max(1, Math.round(nw * scale));
    const th = Math.max(1, Math.round(nh * scale));
    const canvas = createCanvas(tw, th);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, tw, th);
    const blob = await encodeCanvas(canvas, 'image/webp', THUMB_WEBP_QUALITY);
    if (!blob || blob.type !== 'image/webp') return null;
    return await blobToBase64(blob);
  } catch {
    // safe: graceful fallback when browser/test environment cannot encode WebP
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function readFileArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new MediaPickerRequestError('Could not read file'));
    reader.readAsArrayBuffer(file);
  });
}

/** Computes lowercase hex SHA-256 of a browser File with a SubtleCrypto fallback. */
export async function computeFileSha256(file: File): Promise<string | null> {
  try {
    if (typeof file.stream === 'function') return await mediaDigest(file.stream(), file.size);
  } catch {
    // fallback: use SubtleCrypto when ReadableStream digest is unavailable
  }
  try {
    if (globalThis.crypto?.subtle) {
      const hash = await globalThis.crypto.subtle.digest('SHA-256', await readFileArrayBuffer(file));
      return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // safe: skip duplicate probe if SubtleCrypto is unavailable
  }
  return null;
}
