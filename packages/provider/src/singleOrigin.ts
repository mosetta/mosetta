import type { IStoreConnector } from './model';

/**
 * The "SINGLE ORIGIN" config sugar (mirror of storesFromSingleOrigin): dev and small installs
 * describe all stores with one address. The dev worker serves this same list as the
 * `/__mosetta__/providers` descriptor, while the runner builds it LOCALLY as its registry —
 * a registry (with credentials in prod) must never be asked from the target; prod entries will
 * be explicit lists.
 *
 * Order matters: `pick` takes the FIRST fitting entry, so the private-code web connector comes
 * before s3 — reads are fine over web (the same URLs as the CDN serving form), while `list`
 * leads to s3.
 */
export function connectorsFromSingleOrigin(origin: string): IStoreConnector[] {
  if (!origin) return [];
  const base = origin.replace(/\/+$/, '');
  const endpoint = `${base}/__mosetta_s3__/`;
  return [
    { name: 'dev', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint, bucket: 'content' } },
    { name: 'dev', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${base}/` } },
    { name: 'dev', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${base}/private/` } },
    { name: 'dev', store: 'private-code', intent: 'read', connector: { transport: 's3', endpoint, bucket: 'private-code' } },
  ];
}
