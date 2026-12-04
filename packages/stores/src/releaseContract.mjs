export const RELEASE_STORE_CONTRACT_KEY = 'releases/bindings/contract/v1.json';
export const RELEASE_STORE_CONTRACT_HEADER = 'x-mosetta-release-contract';
export const RELEASE_STORE_CONTRACT_VERSION = 'atomic-v1';

const R2_S3_HOST = /^[0-9a-f]{32}\.(?:(?:eu|fedramp)\.)?r2\.cloudflarestorage\.com$/;
const AWS_S3_HOST = /^(?:s3(?:\.(?:dualstack\.)?[a-z]{2}(?:-[a-z]+)+-\d+)?\.amazonaws\.com|s3\.(?:dualstack\.)?cn(?:-[a-z]+)+-\d+\.amazonaws\.com\.cn)$/;

/** Only the documented path-style S3 API origins carry an implicit native contract. */
function isNativeAtomicStore(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && (R2_S3_HOST.test(url.hostname) || AWS_S3_HOST.test(url.hostname));
}

export function declareAtomicReleaseStore(response) {
  const headers = new Headers(response.headers);
  headers.set(RELEASE_STORE_CONTRACT_HEADER, RELEASE_STORE_CONTRACT_VERSION);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Validate the response before a caller that wraps it loses fetch redirect metadata. */
export function attestReleaseStoreRead(response, target) {
  const url = new URL(target);
  const direct = !response.redirected && (!response.url || new URL(response.url).href === url.href);
  if (direct && (response.status === 200 || response.status === 404)) {
    return isNativeAtomicStore(url) ? declareAtomicReleaseStore(response) : response;
  }
  if (!response.headers.has(RELEASE_STORE_CONTRACT_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(RELEASE_STORE_CONTRACT_HEADER);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
