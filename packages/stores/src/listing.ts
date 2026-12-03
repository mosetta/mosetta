import type { IListedObject } from './model';

// Parsing a listing response: REAL S3/R2 answers with `ListObjectsV2` XML, the dev imitation
// with JSON of the same data shape. Sniffed by the body's first character: both formats are
// unambiguous. Pagination (`IsTruncated` + `NextContinuationToken`) is driven by the handle;
// here — a single page only.

const XML_ENTITIES: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': '\'',
};

function unescapeXml(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos);|&#(\d+);|&#x([0-9a-fA-F]+);/g, (m, dec, hex) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return XML_ENTITIES[m] ?? m;
  });
}

function tagValue(block: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return m ? m[1] : null;
}

export interface IListingPage {
  readonly contents: IListedObject[];
  readonly prefixes?: readonly string[];
  /** next page token; null — this page is the last one */
  readonly next: string | null;
}

export function parseListing(body: string): IListingPage {
  if (!body.trimStart().startsWith('<')) {
    // dev imitation: JSON without pagination
    const json = JSON.parse(body) as { CommonPrefixes?: { Prefix: string }[]; Contents?: { Key?: unknown; Size?: unknown; ETag?: unknown; Target?: unknown }[] };
    return {
      contents: (json.Contents ?? [])
        .filter((c) => typeof c.Key === 'string')
        .map((c) => ({
          key: c.Key as string,
          size: Number(c.Size ?? 0),
          etag: typeof c.ETag === 'string' ? c.ETag : '',
          ...(c.Target !== undefined ? { target: c.Target } : {}),
        })),
      ...(json.CommonPrefixes?.length ? { prefixes: json.CommonPrefixes.map(entry => entry.Prefix) } : {}),
      next: null,
    };
  }
  const contents = [...body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)]
    .map(([, block]) => ({
      key: unescapeXml(tagValue(block, 'Key') ?? ''),
      size: Number(tagValue(block, 'Size') ?? 0),
      etag: unescapeXml(tagValue(block, 'ETag') ?? ''),
    }))
    .filter((c) => c.key !== '');
  const prefixes = [...body.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)]
    .map(([, block]) => unescapeXml(tagValue(block, 'Prefix') ?? '')).filter(Boolean);
  const truncated = tagValue(body, 'IsTruncated') === 'true';
  const next = truncated ? unescapeXml(tagValue(body, 'NextContinuationToken') ?? '') : '';
  return { contents, next: next === '' ? null : next, ...(prefixes.length ? { prefixes } : {}) };
}
