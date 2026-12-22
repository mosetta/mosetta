import { matchFuzzy } from '@mosetta/app-kit/search';
import { mediaKindOf } from '@mosetta/content/media';
import type { IMediaFilter, IMediaItem, IMediaPickedMeta } from './mediaModel';

function formatRatio(width: number, height: number): string {
  const ratio = width / height;
  const known: ReadonlyArray<readonly [number, string]> = [
    [16 / 9, '16:9'], [4 / 3, '4:3'], [1, '1:1'], [3 / 2, '3:2'], [9 / 16, '9:16'], [16 / 10, '16:10'],
  ];
  for (const [value, label] of known) {
    if (Math.abs(ratio - value) < 0.03) return label;
  }
  return `${ratio.toFixed(2)}:1`;
}

/** Filtering and labels shared between project media and the picker in a block form. */
export class MediaCatalog {
  static filter(items: readonly IMediaItem[], filter: IMediaFilter): readonly IMediaItem[] {
    const query = filter.query.trim();
    return items.filter((item) => (!filter.unused || !item.inUse)
      && (!filter.kind || mediaKindOf(item.type) === filter.kind)
      && (!filter.publication || item.published === (filter.publication === 'published'))
      && (!query || [item.title, item.originalName, item.description].some((value) => matchFuzzy(value, query) !== null)));
  }

  static titleFromFilename(filename: string): string {
    const base = filename.replace(/\.[^.]*$/, '').replace(/[-_]+/g, ' ').trim();
    return (base || filename).slice(0, 200);
  }

  static dimensionsLabel(item: Pick<IMediaItem, 'width' | 'height'>): string | null {
    if (!item.width || !item.height) return null;
    return `${item.width} × ${item.height} (${formatRatio(item.width, item.height)})`;
  }

  static summary(item: IMediaItem): string {
    const size = item.size >= 1048576 ? `${(item.size / 1048576).toFixed(1)} MB`
      : item.size >= 1024 ? `${(item.size / 1024).toFixed(1)} KB` : `${item.size} B`;
    const date = new Date(item.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    const parts = [item.type.split('/')[1]?.toUpperCase() || item.type.toUpperCase(), size];
    if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
    parts.push(date);
    return parts.join('\u00a0· ');
  }

  static usageLabel(item: IMediaItem): string {
    if (!item.inUse) return 'Unused';
    if (!item.usages.length) return 'In use';
    return item.usages.length === 1 ? '1\u00a0use' : `${item.usages.length}\u00a0uses`;
  }

  static deleteWarning(item: IMediaItem): string {
    return item.historical || item.published
      ? 'Restoring an older revision may leave missing media. External CDN links to this file may stop working. The file will be eligible for permanent removal after 24 hours.'
      : 'The file will disappear from the library and be eligible for permanent removal after 24 hours.';
  }

  static metaOf(item: IMediaItem): IMediaPickedMeta {
    return {
      ...(item.description || item.title ? { alt: item.description || item.title } : {}),
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      mimeType: item.type,
    };
  }
}
