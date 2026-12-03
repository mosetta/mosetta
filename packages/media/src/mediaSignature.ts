import { MediaIntegrityError } from './errors';

const HEADER_LIMIT = 4096;
const text = (b: Uint8Array, offset: number, length: number): string => String.fromCharCode(...b.subarray(offset, offset + length));

function isWebm(header: Uint8Array, size: number): boolean {
  if (text(header, 0, 4) !== '\x1a\x45\xdf\xa3') return false;
  const vint = (offset: number, preserveMarker: boolean) => {
    let mask = 0x80;
    let length = 1;
    while (length <= 4 && !(header[offset] & mask)) {
      mask >>= 1;
      length++;
    }
    if (length > 4 || offset + length > header.length) return null;
    let value = preserveMarker ? header[offset] : header[offset] & (mask - 1);
    for (let i = 1; i < length; i++) value = value * 256 + header[offset + i];
    return { value, next: offset + length };
  };
  const ebml = vint(4, false);
  if (!ebml) return false;
  const end = ebml.next + ebml.value;
  if (end > header.length || end >= size) return false;
  let doctype = '';
  for (let offset = ebml.next; offset < end;) {
    const tag = vint(offset, true);
    const length = tag && vint(tag.next, false);
    if (!tag || !length || length.next + length.value > end) return false;
    if (tag.value === 0x4282) doctype = text(header, length.next, length.value);
    offset = length.next + length.value;
  }
  return doctype === 'webm';
}

function isPng(header: Uint8Array, size: number, view: DataView): boolean {
  return header.length >= 33 && size > 33 && text(header, 0, 8) === '\x89PNG\r\n\x1a\n'
    && view.getUint32(8) === 13 && text(header, 12, 4) === 'IHDR'
    && view.getUint32(16) > 0 && view.getUint32(20) > 0;
}

function isGif(header: Uint8Array, size: number, view: DataView): boolean {
  return size > 13 && header.length >= 13 && ['GIF87a', 'GIF89a'].includes(text(header, 0, 6))
    && view.getUint16(6, true) > 0 && view.getUint16(8, true) > 0;
}

function isJpeg(header: Uint8Array, size: number, view: DataView): boolean {
  return header.length >= 6 && text(header, 0, 3) === '\xff\xd8\xff'
    && header[3] >= 0xc0 && header[3] <= 0xfe && !(header[3] >= 0xd0 && header[3] <= 0xd9)
    && view.getUint16(4) >= 2 && 4 + view.getUint16(4) < size;
}

function isWebp(header: Uint8Array, size: number, view: DataView): boolean {
  return header.length >= 20 && text(header, 0, 4) === 'RIFF' && text(header, 8, 4) === 'WEBP'
    && view.getUint32(4, true) === size - 8 && ['VP8 ', 'VP8L', 'VP8X'].includes(text(header, 12, 4))
    && view.getUint32(16, true) > 0 && view.getUint32(16, true) <= size - 20;
}

function isIsoMedia(header: Uint8Array, size: number, type: string): boolean {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (header.length < 16 || text(header, 4, 4) !== 'ftyp') return false;
  const box = view.getUint32(0);
  if (box < 16 || box >= size || box % 4) return false;
  const brands = [text(header, 8, 4)];
  for (let i = 16; i + 4 <= Math.min(header.length, box); i += 4) brands.push(text(header, i, 4));
  const avif = brands.some((brand) => brand === 'avif' || brand === 'avis');
  return type === 'image/avif' ? avif : !avif && brands.some((brand) => /^(?:mp4[12]|iso[m2-9]|avc1|M4V |dash|MSNV)$/.test(brand));
}

function matches(header: Uint8Array, size: number, type: string): boolean {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  switch (type) {
    case 'image/png': return isPng(header, size, view);
    case 'image/gif': return isGif(header, size, view);
    case 'image/jpeg': return isJpeg(header, size, view);
    case 'image/webp': return isWebp(header, size, view);
    case 'image/avif':
    case 'video/mp4': return isIsoMedia(header, size, type);
    case 'video/webm': return isWebm(header, size);
    default: return false;
  }
}

export function mediaBytesMatchType(bytes: Uint8Array, type: string): boolean {
  return matches(bytes.subarray(0, HEADER_LIMIT), bytes.length, type);
}

/** Verify the container signature before opening a destination, then replay every original byte. */
export async function mediaStreamWithVerifiedType(body: ReadableStream<Uint8Array>, type: string, size: number): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const header = new Uint8Array(Math.min(size, HEADER_LIMIT));
  let offset = 0;
  let remainder: Uint8Array | undefined;
  try {
    while (offset < header.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, header.length - offset);
      header.set(value.subarray(0, take), offset);
      offset += take;
      if (take < value.length) remainder = value.subarray(take);
    }
    if (offset !== header.length || !matches(header, size, type)) {
      throw new MediaIntegrityError('Media bytes do not match the declared format');
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    throw error;
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(header);
      if (remainder) controller.enqueue(remainder);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        // safe: the stream reports the failure to its consumer.
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
}
