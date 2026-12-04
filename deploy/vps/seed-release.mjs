import { release } from '../../packages/build/src/release.mjs';
import { builtDistribution } from '../../packages/cli/src/builtDistribution.mjs';
export { attestReleaseStoreRead, declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '../../packages/stores/src/releaseContract.mjs';

/** Transport only. Package ownership, immutable files and index ordering belong to release(). */
export async function releaseSeedBundle(s3, publicBucket, privateBucket, prefix, directory, concurrency) {
  const store = (bucket) => ({
    get: (key) => s3.request('GET', bucket, prefix + key),
    put: (key, body, meta) => s3.request('PUT', bucket, prefix + key, { ...meta, body }),
  });
  const result = await release({ public: store(publicBucket), private: store(privateBucket) },
    builtDistribution(directory), { label: prefix, concurrency });
  return result.uploaded;
}
