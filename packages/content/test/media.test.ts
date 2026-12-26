// Media rules are pure data: what may go up, how big, under which key. The key carries a
// time stamp (unique → cacheable forever), a readable slug and the extension of the DECLARED type.
import { describe, expect, it } from 'vitest';
import {
  acceptedTypes,
  isAllowedMediaType,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  mediaIssue,
  mediaKindOf,
  mediaObjectKey,
  mediaReference,
  mediaReferences,
  parseMediaReference,
} from '../src/media';

describe('media', () => {
  it('takes raster images and web video only', () => {
    for (const ok of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']) expect(mediaKindOf(ok), ok).toBe('image');
    for (const ok of ['video/mp4', 'video/webm']) expect(mediaKindOf(ok), ok).toBe('video');
    for (const no of ['image/svg+xml', 'text/html', 'video/quicktime', 'application/pdf', '']) expect(isAllowedMediaType(no), no).toBe(false);
    expect(acceptedTypes('video')).toBe('video/mp4,video/webm');
  });

  it('says why a file cannot go up: a type, emptiness, a limit of 20 MB for pictures and 100 MB for video', () => {
    expect(mediaIssue('video/mp4', 50 * 1024 * 1024)).toBeNull();
    expect(mediaIssue('video/mp4', MAX_VIDEO_BYTES + 1)).toMatch(/the video is 100 MB — the limit is 100 MB/);
    expect(mediaIssue('image/png', MAX_IMAGE_BYTES + 1)).toMatch(/limit is 20 MB/);
    expect(mediaIssue('image/png', 0)).toMatch(/empty/);
    expect(mediaIssue('text/html', 10)).toMatch(/not a picture/);
  });

  it('keys: media/<yyyy>/<mm>/<stamp>-<slug>.<ext by type>, slug from the name, never the name\'s extension', () => {
    const now = new Date('2026-09-22T10:00:00Z');
    expect(mediaObjectKey('My Photo (final).PNG', 'image/png', now)).toBe(`media/2026/09/${now.getTime().toString(36)}-my-photo-final.png`);
    expect(mediaObjectKey('evil.html', 'image/jpeg', now)).toMatch(/-evil\.jpg$/);
    expect(mediaObjectKey('Launch clip.MOV', 'video/mp4', now)).toMatch(/-launch-clip\.mp4$/);
    expect(mediaObjectKey('###', 'video/webm', now)).toMatch(/-media\.webm$/);
    expect(mediaObjectKey('x'.repeat(200), 'image/gif', now).length).toBeLessThan(100);
    expect(() => mediaObjectKey('a.svg', 'image/svg+xml', now)).toThrow(/unsupported/);
  });

  it('extracts exact and embedded media references (Markdown, HTML, query strings, uppercase UUIDs) while keeping parseMediaReference strict', () => {
    const a = { resourceId: '11111111-1111-4111-8111-111111111111', incarnation: '22222222-2222-4222-8222-222222222222' };
    const b = { resourceId: '33333333-3333-4333-8333-333333333333', incarnation: '44444444-4444-4444-8444-444444444444' };
    const c = { resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', incarnation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
    const refA = mediaReference(a);
    const refB = mediaReference(b);
    const refC = mediaReference(c);

    expect(parseMediaReference(refA)).toEqual(a);
    expect(parseMediaReference(`${refA}?variant=thumb`)).toBeNull();
    expect(parseMediaReference(`![pic](${refA})`)).toBeNull();

    const found = mediaReferences({
      direct: `${refA}?variant=thumb`,
      md: `Look ![pic](${refB}) and again ![pic](${refB}?variant=thumb)`,
      html: `<img src="https://site.test${refC.toUpperCase()}#top" />`,
      paletteAsset: `site-assets/${'a'.repeat(64)}`,
      trailingExtra: `${refA}/extra`,
    });
    expect(found).toEqual([a, b, c]);
  });
});
