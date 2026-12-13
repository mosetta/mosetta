import { writeTar } from './tar.mjs';

const TERMINATOR_SIZE = 1024;

function* tarParts(entries) {
  for (const entry of entries) {
    const tar = writeTar([entry]);
    yield tar.subarray(0, tar.length - TERMINATOR_SIZE);
  }
  yield new Uint8Array(TERMINATOR_SIZE);
}

/** Compress a tar response using only an entry-sized buffer at a time. */
export function gzipTar(entries) {
  const parts = tarParts(entries);
  const tar = new ReadableStream({
    pull(controller) {
      const part = parts.next();
      if (part.done) controller.close();
      else controller.enqueue(part.value);
    },
    cancel() {
      parts.return();
    },
  });
  return tar.pipeThrough(new CompressionStream('gzip'));
}
