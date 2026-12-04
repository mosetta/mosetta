import { RELEASE_STORE_CONTRACT_HEADER, RELEASE_STORE_CONTRACT_KEY, RELEASE_STORE_CONTRACT_VERSION } from '@mosetta/stores/release-contract';

/** A reserved constant object lets every publisher check its actual write path before a release. */
export { RELEASE_STORE_CONTRACT_KEY };
export const RELEASE_STORE_CONTRACT_BODY = '{"mosettaReleaseStore":1}';
export const RELEASE_STORE_STALE_ETAG = '"mosetta-stale-release-contract"';

const failure = (side, reason) => new Error(`release: ${side} code store ${reason}; use a publication target with atomic conditional writes`);

function isAttested(marker) {
  return !marker.redirected && (marker.status === 200 || marker.status === 404)
    && marker.headers.get(RELEASE_STORE_CONTRACT_HEADER) === RELEASE_STORE_CONTRACT_VERSION;
}

async function checkStore(store, side, marker) {
  const key = RELEASE_STORE_CONTRACT_KEY;
  const meta = { contentType: 'application/json', cacheControl: 'no-cache' };
  const fail = (reason) => failure(side, reason);
  const put = async (condition) => {
    const response = await store.put(key, RELEASE_STORE_CONTRACT_BODY, { ...meta, ...condition });
    await response.body?.cancel();
    return response.status;
  };
  if (marker.status === 404) {
    await marker.body?.cancel();
    const created = await put({ ifNoneMatch: '*' });
    if (![409, 412].includes(created) && (created < 200 || created >= 300)) throw fail(`refused its contract object (HTTP ${created})`);
    marker = await store.get(key);
  }
  const tag = marker.headers.get('etag');
  if (!isAttested(marker) || !marker.ok || !tag || tag === RELEASE_STORE_STALE_ETAG || await marker.text() !== RELEASE_STORE_CONTRACT_BODY) {
    await marker.body?.cancel().catch(() => undefined);
    throw fail('did not return the expected contract object and ETag');
  }
  // Both attempts always send the same inert bytes, even when a transport ignores a condition.
  if (await put({ ifNoneMatch: '*' }) !== 412) throw fail('did not reject creation of an existing key');
  if (await put({ ifMatch: RELEASE_STORE_STALE_ETAG }) !== 412) throw fail('did not reject a stale ETag');
}

export async function verifyReleaseStores(stores) {
  const sides = ['public', 'private'];
  const markers = await Promise.all(sides.map((side) => stores[side].get(RELEASE_STORE_CONTRACT_KEY)));
  const unattested = markers.findIndex((marker) => !isAttested(marker));
  if (unattested !== -1) {
    await Promise.allSettled(markers.map((marker) => marker.body?.cancel()));
    throw failure(sides[unattested], 'does not declare an atomic write contract');
  }
  await Promise.all(sides.map((side, index) => checkStore(stores[side], side, markers[index])));
}
