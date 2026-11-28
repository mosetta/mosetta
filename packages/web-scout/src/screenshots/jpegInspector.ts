import type { IScreenshotDimensions } from './screenshotTypes';

/** Reads dimensions directly from JPEG Start-of-Frame (SOF) binary headers. */
export class JpegInspector {
  /** Returns pixel dimensions read from a JPEG frame header, or `null` for non-JPEG/truncated data. */
  static measure(bytes: ArrayBuffer): IScreenshotDimensions | null {
    const view = new DataView(bytes);
    let offset = 2;
    while (offset + 9 < view.byteLength) {
      if (view.getUint8(offset) !== 0xff) return null;
      const marker = view.getUint8(offset + 1);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          height: view.getUint16(offset + 5),
          width: view.getUint16(offset + 7),
        };
      }
      offset += 2 + view.getUint16(offset + 2);
    }
    return null;
  }
}

/** @deprecated Use `JpegInspector.measure` instead. */
export function jpegSize(bytes: ArrayBuffer): IScreenshotDimensions | null {
  return JpegInspector.measure(bytes);
}
