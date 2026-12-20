import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// A digest pins the operator-supplied executable. Reject unmodified workerd
// even when its own digest was accidentally configured as an approved build.
export async function identity(path) {
  const { dev, ino, size, ctimeNs, mtimeNs } = await stat(path, { bigint: true });
  return [dev, ino, size, ctimeNs, mtimeNs].join('/');
}
export async function checkBinary(path, expected) {
  const fileIdentity = await identity(path);
  const hash = createHash('sha256');
  const marker = Buffer.from('MOSETTA_CPU_LIMIT request used_us=');
  const startupMarker = Buffer.from('MOSETTA_STARTUP_CPU_MS');
  let tail = Buffer.alloc(0),
    hasMarker = false,
    hasStartup = false;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    if (!hasMarker || !hasStartup) {
      const combined = Buffer.concat([tail, chunk]);
      hasMarker ||= combined.includes(marker);
      hasStartup ||= combined.includes(startupMarker);
      tail = combined.subarray(-marker.length);
    }
  }
  if (hash.digest('hex') !== expected || !hasMarker || !hasStartup)
    throw Error('Expected the pinned workerd binary with CPU accounting');
  return fileIdentity;
}
