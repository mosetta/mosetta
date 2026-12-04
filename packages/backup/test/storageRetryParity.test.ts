import { readFileSync } from 'node:fs';
import { gzip, writeTar } from '@mosetta/tar';
import { describe, expect, it } from 'vitest';
import { S3Client } from '../../s3-media/src/s3Client';
import { S3MediaStorage } from '../../s3-media/src/s3MediaStorage';
import { mediaStorageFingerprint } from '../../tenancy/src/tenancy';
import type { IMediaSavedRecord, IMediaTicketRecord } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from '../../tenancy/test/sqlite';
import { LEGACY_SITE_ARCHIVE_FORMAT, SITE_ARCHIVE_FORMAT, sha256Hex } from '../src/manifest';
import { S3BackupBucketClient } from '../src/s3BucketClient';
import { SitePortabilityService } from '../src/siteArchive';

const PRIVATE_MEDIA = '__mosetta_media__/';
const PRIVATE_BUCKET = 'parity-private';
const PUBLIC_BUCKET = 'parity-public';
const fixture = new Uint8Array(readFileSync(new URL('../../media/test/fixtures/signature.png', import.meta.url)));

function localWeakStorage(): typeof fetch {
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; headers: Headers }>();
  return async (input, init) => {
    const request = new Request(input, init);
    const key = new URL(request.url).pathname;
    const existing = objects.get(key);
    switch (request.method) {
      case 'GET':
      case 'HEAD':
        return existing ? new Response(request.method === 'GET' ? existing.bytes : null, { headers: existing.headers })
          : new Response(null, { status: 404 });
      case 'DELETE':
        objects.delete(key);
        return new Response(null, { status: 204 });
      case 'PUT': {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const digest = sha256Hex(bytes);
        const supplied = request.headers.get('x-amz-checksum-sha256');
        if (supplied && Buffer.from(supplied, 'base64').toString('hex') !== digest) return new Response(null, { status: 400 });
        const headers = new Headers({
          'content-length': String(bytes.length),
          'content-type': request.headers.get('content-type') ?? 'application/octet-stream',
          etag: `"${digest}"`,
        });
        // Emulates an S3 endpoint without conditional writes and without a checksum response header.
        objects.set(key, { bytes, headers });
        return new Response(null, { headers });
      }
      default:
        return new Response(null, { status: 405 });
    }
  };
}

function provider() {
  const endpoint = process.env.MOSETTA_RETRY_TEST_ENDPOINT;
  const projectsBucket = process.env.MOSETTA_RETRY_TEST_PRIVATE_BUCKET ?? PRIVATE_BUCKET;
  const cdnBucket = process.env.MOSETTA_RETRY_TEST_PUBLIC_BUCKET ?? PUBLIC_BUCKET;
  if (!endpoint) return {
    endpoint: 'http://parity.invalid/', projectsBucket, cdnBucket, region: 'auto', fetch: localWeakStorage(),
    credentials: { accessKeyId: 'local-fixture', secretAccessKey: 'local-fixture' },
  };
  const url = new URL(endpoint);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && (process.env.MOSETTA_RETRY_TEST_ALLOW_REMOTE !== '1' || !process.env.MOSETTA_RETRY_TEST_PRIVATE_BUCKET || !process.env.MOSETTA_RETRY_TEST_PUBLIC_BUCKET)) {
    throw new Error('Remote storage requires opt-in and explicit scratch bucket names');
  }
  const accessKeyId = process.env.MOSETTA_RETRY_TEST_KEY;
  const secretAccessKey = process.env.MOSETTA_RETRY_TEST_SECRET;
  if (!accessKeyId || !secretAccessKey || projectsBucket === cdnBucket) throw new Error('Provide storage test credentials and separate scratch buckets');
  return { endpoint, projectsBucket, cdnBucket, region: process.env.MOSETTA_RETRY_TEST_REGION ?? 'auto', fetch, credentials: { accessKeyId, secretAccessKey } };
}

async function archive(format: string, bytes: Uint8Array): Promise<Uint8Array> {
  const name = 'content/portable-page.txt';
  const manifest = {
    format, projectId: 'source', hasAppDatabase: false,
    ...(format === SITE_ARCHIVE_FORMAT && { hasEditorState: false }),
    files: [{ path: name, bytes: bytes.length, sha256: sha256Hex(bytes), contentType: 'text/plain' }],
  };
  return gzip(writeTar([{ name, data: bytes }, { name: 'manifest.json', data: new TextEncoder().encode(JSON.stringify(manifest)) }]));
}

describe('storage retry contract', () => {
  it('resumes an interrupted import, preserves legacy bytes and reserves one digest for both archive formats', async () => {
    const config = provider();
    const project = 'parity-' + crypto.randomUUID();
    const key = `projects/${project}/portable-page.txt`;
    const priorProject = 'parity-' + crypto.randomUUID();
    const priorKey = `projects/${priorProject}/portable-page.txt`;
    const db = migrated();
    const raw = new S3BackupBucketClient(config);
    const original = Uint8Array.of(42);
    const different = Uint8Array.of(63);
    const legacy = await archive(LEGACY_SITE_ARCHIVE_FORMAT, original);
    const current = await archive(SITE_ARCHIVE_FORMAT, original);
    const conflicting = await archive(SITE_ARCHIVE_FORMAT, different);
    const target = { targetProjectId: project };
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let injected = false;
    const interrupted = new S3BackupBucketClient({
      ...config, fetch: async (input, init) => {
        if (init?.method !== 'PUT' || injected) return config.fetch(input, init);
        injected = true;
        started.resolve();
        await resume.promise;
        const response = await config.fetch(input, init);
        if (!response.ok) return response;
        await response.body?.cancel();
        throw new Error('Fixture lost the committed write acknowledgement');
      },
    });
    const sqld = { registryDatabase: () => d1Like(db), listProjects: () => Promise.resolve([]), dumpNamespace: () => Promise.resolve(null), restoreNamespace: () => Promise.resolve() };
    const peer = new SitePortabilityService({ ...config, sqld, s3: raw });
    const one = new SitePortabilityService({ ...config, sqld, s3: interrupted });
    const incomplete = expect(one.importSite(legacy, target)).rejects.toThrow();
    try {
      await Promise.race([started.promise, incomplete.then(() => {
        throw new Error('Archive failed before its first object PUT');
      })]);
      await expect(peer.importSite(conflicting, target)).rejects.toMatchObject({ status: 409 });
      expect(await raw.getBytes(config.projectsBucket, key)).toBeNull();
      resume.resolve();
      await incomplete;
      const written = await raw.getBytes(config.projectsBucket, key);
      expect(written?.bytes).toEqual(original);
      await expect(peer.importSite(current, target)).resolves.toMatchObject({ contentFilesRestored: 1 });
      await expect(peer.importSite(conflicting, target)).rejects.toMatchObject({ status: 409 });
      expect(await raw.getBytes(config.projectsBucket, key)).toEqual(written);
      expect(db.prepare('SELECT sha256 FROM site_archive_object_digests WHERE bucket=? AND object_key=?').get(config.projectsBucket, key)).toEqual({ sha256: sha256Hex(original) });

      await raw.putBytes({ bucket: config.projectsBucket, key: priorKey, bytes: original, contentType: 'text/plain' });
      await expect(peer.importSite(conflicting, { targetProjectId: priorProject })).rejects.toMatchObject({ status: 409 });
      await expect(peer.importSite(legacy, { targetProjectId: priorProject })).resolves.toMatchObject({ contentFilesRestored: 1 });
      expect((await raw.getBytes(config.projectsBucket, priorKey))?.bytes).toEqual(original);
    } finally {
      resume.resolve();
      await incomplete.catch(() => undefined);
      await Promise.all([key, priorKey].map((item) => raw.deleteKey(config.projectsBucket, item)));
      db.close();
    }
  });

  it('rejects different bytes on a live upload ticket and preserves the staged, saved and released bytes', async () => {
    const config = provider();
    const projectId = 'parity-' + crypto.randomUUID();
    const prefix = `projects/${projectId}/`;
    const asset = crypto.randomUUID();
    const sourceKey = '1'.repeat(64);
    const digest = sha256Hex(fixture);
    const client = new S3Client({ ...config, internalEndpoint: config.endpoint });
    const reader = new S3BackupBucketClient(config);
    const physical = {
      projectId, profileId: 'parity', endpoint: config.endpoint, privateBucket: config.projectsBucket, publicBucket: config.cdnBucket,
      privatePrefix: prefix, publicPrefix: prefix, publicBase: `https://cdn.invalid/${prefix}`,
    };
    const storage = new S3MediaStorage({
      projectId, sourceKey, sourceGeneration: 1, client,
      binding: { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: await mediaStorageFingerprint(physical) },
    });
    const ticket: IMediaTicketRecord = {
      projectId, sourceKey, sourceGeneration: 1, ticketDigest: digest, resourceId: asset, incarnation: asset,
      accessVersion: 1, scopeId: 'common', ownerPersonId: 'fixture', ownerProofDigest: digest, continuation: {} as IMediaTicketRecord['continuation'],
      commandDigest: digest, sha256: digest, size: fixture.length, type: 'image/png',
      stagingKey: `staging/${projectId}/${asset}/${asset}`, finalKey: `media/${asset}/picture.png`,
      issueOperationId: crypto.randomUUID(), publishOperationId: crypto.randomUUID(), expiresAtMs: Date.now() + 120_000,
    };
    const savedKey = `saved/${projectId}/${asset}/${asset}/${digest}`;
    const check = () => undefined;
    const privateKeys = [ticket.stagingKey, savedKey].map(key => prefix + PRIVATE_MEDIA + key);
    const publicKey = prefix + ticket.finalKey;
    try {
      const { method, url, headers } = await storage.issue(ticket, check);
      const upload = async (body: Uint8Array<ArrayBuffer>) => {
        const response = await config.fetch(url, { method, headers, body });
        await response.body?.cancel();
        return response.status;
      };
      expect(await upload(fixture)).toBe(200);
      const source = await storage.inspectStage(ticket, check);
      const plan = { ticket, source, savedKey, copyDigest: digest };
      const saved = await storage.save(plan, check);
      const record: IMediaSavedRecord = {
        projectId, resourceId: asset, incarnation: asset, completionOperationId: ticket.publishOperationId,
        sourceKey, sourceGeneration: 1, savedKey, savedVersion: saved.version, sha256: digest, size: fixture.length,
        type: 'image/png', md5: null, finalKey: ticket.finalKey,
      };
      const release = { asset: record, source: saved, copyDigest: digest, beforePublicWrite: check };
      const published = await storage.publish(release, check);
      expect([200, 412]).toContain(await upload(fixture));
      const different = fixture.slice();
      different[different.length - 1] ^= 1;
      expect([400, 412]).toContain(await upload(different));
      expect(await storage.save(plan, check)).toEqual(saved);
      expect(await storage.publish(release, check)).toEqual(published);
      for (const key of privateKeys) expect((await reader.getBytes(config.projectsBucket, key))?.bytes).toEqual(fixture);
      expect((await reader.getBytes(config.cdnBucket, publicKey))?.bytes).toEqual(fixture);
    } finally {
      await Promise.all([...privateKeys.map(key => reader.deleteKey(config.projectsBucket, key)), reader.deleteKey(config.cdnBucket, publicKey)]);
    }
  });
});
