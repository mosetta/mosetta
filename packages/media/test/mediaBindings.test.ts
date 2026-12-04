import type { IStoreConnector } from '@mosetta/stores';
import type { IManagedMediaProfile, IMediaTicketRecord, IProjectRecord } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import {
  MediaAuthError,
  MediaBindingAllocator,
  MediaBindingConfig,
} from '../src/media';

const validProfile: IManagedMediaProfile = {
  id: 'managed-r2',
  endpoint: 'https://s3.example.invalid/',
  privateBucket: 'private-bucket',
  publicBucket: 'public-bucket',
  publicBase: 'https://cdn.example.invalid/',
};

function makeProviders(projectId: string, overrides?: Partial<{
  endpoint: string;
  privateBucket: string;
  publicBucket: string;
  privatePrefix: string;
  publicPrefix: string;
  publicBase: string;
  credentials: { readonly accessKeyId: string; readonly secretAccessKey: string } | undefined;
}>): IStoreConnector[] {
  const endpoint = overrides?.endpoint ?? 'https://s3.example.invalid/';
  const privateBucket = overrides?.privateBucket ?? 'private-bucket';
  const publicBucket = overrides?.publicBucket ?? 'public-bucket';
  const privatePrefix = overrides?.privatePrefix ?? `projects/${projectId}/`;
  const publicPrefix = overrides?.publicPrefix ?? `projects/${projectId}/`;
  const publicBase = overrides?.publicBase ?? `https://cdn.example.invalid/${publicPrefix}`;
  const credentials = overrides && 'credentials' in overrides
    ? overrides.credentials
    : { accessKeyId: 'ak-test', secretAccessKey: 'sk-test-secret' };

  return [
    {
      name: 'working',
      store: 'content',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: privateBucket, prefix: privatePrefix, credentials },
    },
    {
      name: 'published',
      store: 'media',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: publicBucket, prefix: publicPrefix, credentials },
    },
    {
      name: 'cdn',
      store: 'media',
      intent: 'read',
      connector: { transport: 'web', url: publicBase },
    },
  ];
}

function makeProject(projectId: string, overrides?: Partial<IProjectRecord>): IProjectRecord {
  return {
    id: projectId,
    subdomain: 'demo',
    namespace: 'demo',
    ownerId: 'person-1',
    status: 'active',
    ready: true,
    mode: 'shared',
    storage: { bucket: 'private-bucket', prefix: `projects/${projectId}/` },
    createdAtMs: 0,
    ...overrides,
  } as IProjectRecord;
}

describe('MediaBindingConfig & MediaBindingAllocator', () => {
  it('classifies loopback and RFC1918 private hostnames accurately', () => {
    for (const priv of ['localhost', '::1', '[::1]', 'garage', 's3.local', 'minio.internal', '127.0.0.1', '10.0.0.5', '192.168.1.20', '172.16.0.1', '172.31.255.254']) {
      expect(MediaBindingConfig.isLoopbackOrPrivateHost(priv)).toBe(true);
    }
    for (const pub of ['s3.amazonaws.com', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.1.1']) {
      expect(MediaBindingConfig.isLoopbackOrPrivateHost(pub)).toBe(false);
    }
  });

  it('validates base URLs for https, insecure http, and private http modes', () => {
    expect(MediaBindingConfig.parseBaseUrl('https://cdn.example.invalid/assets')).toBe('https://cdn.example.invalid/assets/');
    expect(() => MediaBindingConfig.parseBaseUrl('http://cdn.example.invalid/')).toThrow();
    expect(MediaBindingConfig.parseBaseUrl('http://cdn.example.invalid', { allowHttp: true })).toBe('http://cdn.example.invalid/');
    expect(MediaBindingConfig.parseBaseUrl('http://minio.internal:9000', { allowPrivateHttp: true })).toBe('http://minio.internal:9000/');
    expect(() => MediaBindingConfig.parseBaseUrl('http://public.example.invalid:9000', { allowPrivateHttp: true })).toThrow();
    expect(() => MediaBindingConfig.parseBaseUrl('https://user:pass@cdn.example.invalid/')).toThrow();
    expect(() => MediaBindingConfig.parseBaseUrl('https://cdn.example.invalid/?x=1')).toThrow();
    expect(() => MediaBindingConfig.parseBaseUrl('https://cdn.example.invalid/#frag')).toThrow();
    expect(() => MediaBindingConfig.parseBaseUrl(42)).toThrow();
  });

  it('validates managed media profiles and rejects malformed or unexpected keys', () => {
    expect(MediaBindingConfig.parseProfile(validProfile)).toEqual(validProfile);
    const withInternal = MediaBindingConfig.parseProfile({
      ...validProfile,
      endpoint: 'http://garage:3900',
      publicEndpoint: 'https://s3-public.example.invalid/',
    });
    expect(withInternal.endpoint).toBe('http://garage:3900/');

    expect(() => MediaBindingConfig.parseProfile(null)).toThrow();
    expect(() => MediaBindingConfig.parseProfile([])).toThrow();
    expect(() => MediaBindingConfig.parseProfile({ ...validProfile, extra: 'nope' })).toThrow();
    expect(() => MediaBindingConfig.parseProfile({ ...validProfile, privateBucket: 'same-bucket', publicBucket: 'same-bucket' })).toThrow();
    expect(() => MediaBindingConfig.parseProfile({ ...validProfile, privateBucket: 'INVALID_BUCKET' })).toThrow();
    expect(() => MediaBindingConfig.parseProfile({ ...validProfile, id: '' })).toThrow();
  });

  it('extracts matching S3/web connectors and rejects mismatches or missing credentials', () => {
    const projectId = 'proj-123';
    const resolved = MediaBindingConfig.extractConnectors(validProfile, makeProviders(projectId));
    expect(resolved.working.bucket).toBe('private-bucket');
    expect(resolved.published.bucket).toBe('public-bucket');
    expect(resolved.publicBase).toBe(`https://cdn.example.invalid/projects/${projectId}/`);

    expect(() => MediaBindingConfig.extractConnectors(validProfile, [])).toThrow();
    expect(() => MediaBindingConfig.extractConnectors(validProfile, makeProviders(projectId, { credentials: undefined }))).toThrow();
    expect(() => MediaBindingConfig.extractConnectors(validProfile, makeProviders(projectId, { privateBucket: 'wrong-bucket' }))).toThrow();
    expect(() => MediaBindingConfig.extractConnectors(validProfile, makeProviders(projectId, { publicBase: 'https://other.invalid/projects/proj-123/' }))).toThrow();
    expect(() => MediaBindingConfig.extractConnectors(validProfile, makeProviders(projectId, { privatePrefix: '/leading-slash/' }))).toThrow();
  });

  it('allocates a fingerprinted managed media binding and refuses invalid project storage configurations', async () => {
    const projectId = 'proj-alloc-1';
    const project = makeProject(projectId);
    const providers = makeProviders(projectId);

    const binding = await MediaBindingAllocator.create({ profileInput: validProfile, project, providers });
    expect(binding.projectId).toBe(projectId);
    expect(binding.profileId).toBe(validProfile.id);
    expect(binding.physicalFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(binding.bindingId).toBeTruthy();

    await expect(
      MediaBindingAllocator.create({
        profileInput: validProfile,
        project: makeProject(projectId, { mode: 'dedicated' as IProjectRecord['mode'] }),
        providers,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    await expect(
      MediaBindingAllocator.create({
        profileInput: validProfile,
        project: makeProject(projectId, { storage: { bucket: 'other-bucket', prefix: `projects/${projectId}/` } }),
        providers,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });

  it('presigns staging PUT URLs using publicEndpoint when provided and enforces ticket expiration checkpoints', async () => {
    const nowMs = 1_700_000_000_000;
    const ticket = {
      stagingKey: 'staging/proj-1/res-1/inc-1',
      type: 'image/png',
      size: 128,
      sha256: '42'.repeat(32),
      expiresAtMs: nowMs + 60_000,
    } as IMediaTicketRecord;
    const checkpoint = vi.fn();
    const signed = await MediaBindingAllocator.presignStagingUpload({
      target: {
        endpoint: 'http://garage:3900/',
        publicEndpoint: 'https://uploads.example.invalid',
        bucket: 'private-bucket',
        privatePrefix: 'projects/proj-1/',
        credentials: { accessKeyId: 'ak-1', secretAccessKey: 'sk-1' },
      },
      ticket,
      checkpoint,
      now: () => nowMs,
    });
    expect(signed.method).toBe('PUT');
    expect(signed.url).toContain('https://uploads.example.invalid/private-bucket/projects/proj-1/__mosetta_media__/staging/');
    expect(signed.headers).toEqual({
      'content-type': 'image/png',
      'if-none-match': '*',
      'cache-control': 'private, no-store',
      'x-amz-checksum-sha256': btoa('B'.repeat(32)),
    });
    expect(new URL(signed.url).searchParams.get('X-Amz-SignedHeaders'))
      .toBe('cache-control;content-length;content-type;host;if-none-match;x-amz-checksum-sha256');
    expect(checkpoint).toHaveBeenCalledTimes(2);

    await expect(
      MediaBindingAllocator.presignStagingUpload({
        target: {
          endpoint: 'https://s3.example.invalid/',
          bucket: 'private-bucket',
          privatePrefix: 'projects/proj-1/',
          credentials: { accessKeyId: 'ak-1', secretAccessKey: 'sk-1' },
        },
        ticket: { ...ticket, expiresAtMs: nowMs + 500 },
        checkpoint,
        now: () => nowMs,
      }),
    ).rejects.toBeInstanceOf(MediaAuthError);

    let tick = 0;
    await expect(
      MediaBindingAllocator.presignStagingUpload({
        target: {
          endpoint: 'https://s3.example.invalid/',
          bucket: 'private-bucket',
          privatePrefix: 'projects/proj-1/',
          credentials: { accessKeyId: 'ak-1', secretAccessKey: 'sk-1' },
        },
        ticket: { ...ticket, expiresAtMs: nowMs + 5_000 },
        checkpoint,
        now: () => (++tick === 1 ? nowMs : nowMs + 10_000),
      }),
    ).rejects.toBeInstanceOf(MediaAuthError);
  });
});
