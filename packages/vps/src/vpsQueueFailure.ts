import { channel } from 'node:diagnostics_channel';

const failures = channel('mosetta.vps.failure');
type TQueueFailure = 'lookupExpired' | 'lookupFull' | 'readerExpired' | 'readerFull' | 'writerFull';

// These count attempts. A recovered retry need not result in an HTTP failure.
export function queueFailure(kind: TQueueFailure): void {
  if (failures.hasSubscribers) failures.publish(kind);
}
