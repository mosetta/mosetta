import type { IS3GetOptions } from '@mosetta/s3-media/http';
import type { IRange } from './objectFiles';
import type { IMetadata, ObjectIndex } from './objectIndex';

export interface IFsReadOptions extends IS3GetOptions {
  readonly ifNoneMatch?: string;
  readonly head?: boolean;
}

function rangeOf(size: number, header: string): IRange | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !(match[1] || match[2]) || size === 0) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

function matches(etag: string, header?: string): boolean {
  return header === '*' || Boolean(header?.split(',').some(value => value.trim() === etag));
}

export function readCondition(etag: string, options: IFsReadOptions): Response | null {
  if (options.ifMatch && !matches(etag, options.ifMatch)) return new Response(null, { status: 412 });
  if (matches(etag, options.ifNoneMatch)) return new Response(null, { status: 304, headers: { etag } });
  return null;
}

export function objectResponse(index: ObjectIndex, row: IMetadata, options: IFsReadOptions): Response {
  const conditional = readCondition(row.etag, options);
  if (conditional) return conditional;
  const range = options.range && !options.head ? rangeOf(row.size, options.range) : undefined;
  if (range === null) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${row.size}` } });
  const headers = new Headers({
    ...(row.metadata ? JSON.parse(row.metadata) as Record<string, string> : {}),
    etag: row.etag,
    'content-length': String(range ? range.end - range.start + 1 : row.size),
    'content-type': row.contentType,
    'accept-ranges': 'bytes',
  });
  if (row.metadata) headers.set('last-modified', index.lastModified(row).toUTCString());
  if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${row.size}`);
  if (row.cacheControl) headers.set('cache-control', row.cacheControl);
  return new Response(options.head ? null : index.body(row, range), { status: range ? 206 : 200, headers });
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Keep continuation tokens opaque. A grouped prefix sorts before all its children. */
export function listing(index: ObjectIndex, bucket: string, query: URLSearchParams): Response {
  const prefix = query.get('prefix') ?? '';
  const token = query.get('continuation-token');
  const after = token ? Buffer.from(token, 'base64url').toString() : query.get('start-after') ?? '';
  const limit = Math.min(1000, Number(query.get('max-keys') ?? 1000));
  if (!Number.isInteger(limit) || limit < 1) return new Response(null, { status: 400 });
  const delimiter = query.get('delimiter');
  const contents: string[] = [];
  let previous = '';
  let next = '';
  for (const row of index.list(bucket, prefix, after)) {
    const split = delimiter ? row.key.indexOf(delimiter, prefix.length) : -1;
    const name = split < 0 ? row.key : row.key.slice(0, split + delimiter!.length);
    if (name === previous || name === after) continue;
    if (contents.length >= limit) {
      next = Buffer.from(previous).toString('base64url');
      break;
    }
    previous = name;
    contents.push(split < 0
      ? `<Contents><Key>${xml(name)}</Key><LastModified>${index.lastModified(row).toISOString()}</LastModified><Size>${row.size}</Size><ETag>${xml(row.etag)}</ETag></Contents>`
      : `<CommonPrefixes><Prefix>${xml(name)}</Prefix></CommonPrefixes>`);
  }
  const cursor = next ? `<NextContinuationToken>${next}</NextContinuationToken>` : '';
  return new Response(`<ListBucketResult><IsTruncated>${Boolean(next)}</IsTruncated>${cursor}${contents.join('')}</ListBucketResult>`,
    { headers: { 'content-type': 'application/xml' } });
}
