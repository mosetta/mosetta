/** Remove stale rights, bucket creation and key-local aliases before granting the two public buckets. */
export async function restrictGaragePublicReader(admin, readerId, publicIds) {
  const reader = await admin('POST', `/v2/UpdateKey?id=${encodeURIComponent(readerId)}`, { deny: { createBucket: true } });
  if (!reader.ok || !Array.isArray(reader.json?.buckets)) throw new Error('[init] Unable to reconcile the public reader');
  for (const previous of reader.json.buckets) {
    const deny = await admin('POST', '/v2/DenyBucketKey', {
      bucketId: previous.id, accessKeyId: readerId,
      permissions: { read: !publicIds.has(previous.id), write: true, owner: true },
    });
    if (!deny.ok) throw new Error('[init] Unable to remove stale public-reader permissions');
    for (const localAlias of previous.localAliases ?? []) {
      const removed = await admin('POST', '/v2/RemoveBucketAlias', { bucketId: previous.id, accessKeyId: readerId, localAlias });
      if (!removed.ok) throw new Error('[init] Unable to clear a public-reader bucket alias');
    }
  }

  for (const bucketId of publicIds) {
    const granted = await admin('POST', '/v2/AllowBucketKey', {
      bucketId, accessKeyId: readerId, permissions: { read: true, write: false, owner: false },
    });
    if (!granted.ok) throw new Error('Unable to grant public bucket read access');
  }
}
