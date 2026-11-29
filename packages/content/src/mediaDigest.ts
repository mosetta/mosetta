import { Hash } from 'fast-sha256';
import { ContentInvariantError } from './errors';
import { MAX_VIDEO_BYTES } from './media';

/** Browser and caller adapter only. Root independently hashes/verifies the stored bytes. */
export async function mediaDigest(stream: ReadableStream<Uint8Array>, expectedSize: number): Promise<string> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > MAX_VIDEO_BYTES) {
    throw new ContentInvariantError('MEDIA_INVALID_SIZE', 'Invalid media size');
  }
  const hash = new Hash();
  const reader = stream.getReader();
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > expectedSize) throw new ContentInvariantError('MEDIA_SIZE_CHANGED', 'The file size changed');
      hash.update(next.value);
    }
    if (size !== expectedSize) throw new ContentInvariantError('MEDIA_SIZE_CHANGED', 'The file size changed');
    return [...hash.digest()].map((one) => one.toString(16).padStart(2, '0')).join('');
  } finally {
    hash.clean();
    await reader.cancel();
  }
}
