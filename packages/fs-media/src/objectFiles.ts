import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream, lstatSync, mkdirSync, openSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '@mosetta/core';
import { safeStoreKey } from '@mosetta/stores';

export class FsMediaError extends AppError {
  constructor(message: string, parentError?: Error) {
    super({ appErrorType: 'FS_MEDIA_ERROR', message, parentError });
  }
}

export interface ITarget {
  readonly bucket: string;
  readonly key: string;
}

export type TObjectBody = string | Uint8Array | ReadableStream<Uint8Array>;

export function validateBucket(bucket: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bucket)) throw new FsMediaError('Invalid bucket');
}

export function target(bucket: string, key: string): ITarget {
  validateBucket(bucket);
  return { bucket, key: safeStoreKey(key) };
}

// The process exclusively owns this root. Never follow links, including in ancestors of a key.
// Use the exact key (no second URI decoding; literal percent signs occur in release markers).
export function objectPath(root: string, object: ITarget, create = false): string {
  const { bucket, key } = target(object.bucket, object.key);
  const parts = [bucket, ...key.split('/')];
  const name = parts.pop()!;
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new FsMediaError('Unsafe object directory');
    if (!stat && create) mkdirSync(path, { mode: 0o700 });
  }
  path = join(path, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new FsMediaError('Unsafe object file');
  return path;
}

export interface IRange {
  readonly start: number;
  readonly end: number;
}

// Pin the inode before returning the body: an overwrite or LRU eviction may run before the first pull.
export function readStream(path: string, range?: IRange): ReadableStream<Uint8Array> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const stream = createReadStream(path, { fd, ...range });
  return Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
}

export class StagedFile {
  readonly name = `.part-${randomUUID()}`;

  readonly path: string;

  private readonly hash = createHash('sha256');

  private md5Hash?: ReturnType<typeof createHash>;

  md5?: string;

  indexed = false;

  size = 0;

  sha256 = '';

  constructor(root: string, verifyMd5 = false) {
    if (verifyMd5) this.md5Hash = createHash('md5');
    this.path = join(root, this.name);
  }

  private async *chunks(body: TObjectBody, limit?: number): AsyncGenerator<Uint8Array> {
    const source = typeof body === 'string' ? [Buffer.from(body)] : body instanceof Uint8Array ? [body] : body as unknown as AsyncIterable<Uint8Array>;
    for await (const chunk of source) {
      this.size += chunk.length;
      if (limit !== undefined && this.size > limit) throw new FsMediaError('Object exceeds declared size');
      this.hash.update(chunk);
      this.md5Hash?.update(chunk);
      yield chunk;
    }
  }

  async write(body: TObjectBody, limit?: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const fd = openSync(this.path, 'wx', 0o600);
    const output = createWriteStream(this.path, { fd, flush: true });
    await pipeline(this.chunks(body, limit), output, { signal });
    this.sha256 = this.hash.digest('hex');
    this.md5 = this.md5Hash?.digest('base64');
  }

  setModified(modified: Date): void {
    utimesSync(this.path, modified, modified);
  }

  discard(): void {
    // Once indexed the intent owns the file until its rename succeeds, even after an I/O failure.
    if (!this.indexed) rmSync(this.path, { force: true });
  }
}
