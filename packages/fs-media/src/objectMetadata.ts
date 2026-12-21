import { FsMediaError } from './objectFiles';
import type { IFsWriteOptions } from './fsMedia';

const retained = ['content-disposition', 'content-language', 'content-encoding', 'expires'];

// This whitelist applies to offline migrations too. Never replay arbitrary response headers.
export function retainedMetadata(headers: Headers): Record<string, string> {
  const values: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (retained.includes(name) || name.startsWith('x-amz-meta-')) values[name] = value;
  });
  return values;
}

export function importTag(value: string): string {
  const tag = value.startsWith('"') ? value : `"${value}"`;
  if (!/^"[^"\s]+"$/.test(tag)) throw new FsMediaError('Invalid imported ETag');
  return tag;
}

export function importTime(value: NonNullable<IFsWriteOptions['importLastModified']>): Date {
  const modified = new Date(value);
  if (!Number.isFinite(modified.getTime())) throw new FsMediaError('Invalid imported modification time');
  return modified;
}
