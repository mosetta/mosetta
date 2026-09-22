// Media rules are pure data: what may go up, how big, under which key. The key carries a
// time stamp (unique → cacheable forever), a readable slug and the extension of the DECLARED type.
import { describe, expect, it } from 'vitest';
import { decodeBase64, isAllowedMediaType, MAX_MEDIA_BYTES, mediaObjectKey } from '../../content/src/media';

describe('media', () => {
  it('takes raster images only', () => {
    for (const ok of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']) expect(isAllowedMediaType(ok), ok).toBe(true);
    for (const no of ['image/svg+xml', 'text/html', 'application/pdf', '']) expect(isAllowedMediaType(no), no).toBe(false);
  });

  it('keys: media/<yyyy>/<mm>/<stamp>-<slug>.<ext by type>, slug from the name, never the name\'s extension', () => {
    const now = new Date('2026-09-22T10:00:00Z');
    expect(mediaObjectKey('My Photo (final).PNG', 'image/png', now)).toBe(`media/2026/09/${now.getTime().toString(36)}-my-photo-final.png`);
    expect(mediaObjectKey('evil.html', 'image/jpeg', now)).toMatch(/-evil\.jpg$/);
    expect(mediaObjectKey('###', 'image/webp', now)).toMatch(/-image\.webp$/);
    expect(mediaObjectKey('x'.repeat(200), 'image/gif', now).length).toBeLessThan(100);
    expect(() => mediaObjectKey('a.svg', 'image/svg+xml', now)).toThrow(/unsupported/);
  });

  it('decodes base64 strictly; the limit is 8 MB', () => {
    expect([...decodeBase64('aGVsbG8=')]).toEqual([104, 101, 108, 108, 111]);
    expect(() => decodeBase64('not base64!!')).toThrow(/base64/);
    expect(() => decodeBase64('abc')).toThrow(/base64/);
    expect(MAX_MEDIA_BYTES).toBe(8 * 1024 * 1024);
  });
});
