import { PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import type { IGcDeletedMediaRow } from '@mosetta/tenancy';
import type { IGcPlannedObjectDelete, IGcProjectSnapshot } from './gcTypes';

export function planDeletedMedia(snapshot: IGcProjectSnapshot, deletes: IGcPlannedObjectDelete[]): IGcDeletedMediaRow[] {
  // Saved bytes use the content connector's private namespace. Public copies use the
  // media connector. The receipt, not a bucket listing or object mtime, sets the grace.
  const cutoff = snapshot.nowMs - Math.max(24 * 60 * 60 * 1000, snapshot.graceWindowMs);
  const deletedMedia = (snapshot.deletedMedia ?? []).filter((row) => row.deletedAt < cutoff
    && row.projectId === snapshot.projectId && row.savedKey.startsWith('saved/')
    && (!row.publicKey || row.publicKey.startsWith('media/')));
  for (const row of deletedMedia) {
    deletes.push({ store: 'content', key: PRIVATE_MEDIA_PREFIX + row.savedKey, size: row.size, category: 'orphanMedia' });
    if (row.thumbKey && row.thumbKey.startsWith('thumbs/')) {
      deletes.push({ store: 'content', key: PRIVATE_MEDIA_PREFIX + row.thumbKey, size: 0, category: 'orphanMedia' });
    }
    if (row.publicKey) deletes.push({ store: 'media', key: row.publicKey, size: row.size, category: 'orphanMedia' });
  }
  return deletedMedia;
}
