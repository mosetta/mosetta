import { isReleaseArtifactBindingKey, RELEASE_BINDINGS_PREFIX } from '@mosetta/build/release-artifacts';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IStoreCapability } from '@mosetta/stores';

const PREFIX = 'releases/reservations/';

/**
 * LIST can omit CAS-backed objects and local stores need not report LastModified.
 * Record the key in ordinary object storage before reserving it. Only the trusted
 * host can write this namespace. No private file names or hashes cross stores.
 */
export async function recordReservation(store: Pick<IStoreCapability, 'put'>, key: string, size: number): Promise<void> {
  const receipt = `${PREFIX}${Date.now()}/${size}/${key.slice(RELEASE_BINDINGS_PREFIX.length)}`;
  const result = await store.put(receipt, '', { contentType: 'text/plain', ifNoneMatch: '*' });
  await result.body?.cancel();
  if (!result.ok && result.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
}

export function reservationOf(key: string): { key: string; at: number; size: number } | null {
  if (!key.startsWith(PREFIX)) return null;
  const match = /^(\d{13})\/(\d{1,10})\/(.+)$/.exec(key.slice(PREFIX.length));
  if (!match) return null;
  const marker = RELEASE_BINDINGS_PREFIX + match[3];
  return isReleaseArtifactBindingKey(marker) ? { key: marker, at: Number(match[1]), size: Number(match[2]) } : null;
}

/** The interceptor runs after ConnectorHandle's body hash/SigV4 signing, before actual fetch. */
export async function physicalDigest(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const request = new Request(input, init);
  const bytes = new Uint8Array(await request.arrayBuffer());
  const body = await crypto.subtle.digest('SHA-256', bytes);
  const headers = [...request.headers].sort(([left], [right]) => left.localeCompare(right));
  return ProjectCataloguePolicy.hash(JSON.stringify([request.method, request.url, headers, [...new Uint8Array(body)]]));
}
