import type { ITarEntry } from './tar.mjs';

export function gzipTar(entries: readonly ITarEntry[]): ReadableStream<Uint8Array<ArrayBuffer>>;
