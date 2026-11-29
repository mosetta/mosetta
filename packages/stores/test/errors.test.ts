import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  CapabilityError,
  ConnectorHandle,
  presignUrl,
  StoreCapabilityNotGrantedError,
  StoreError,
  StoreListError,
  StoreOpError,
  StorePresignError,
} from '../src/stores';
import type { IStoreConnector } from '../src/stores';

const webConnector: IStoreConnector = {
  name: 'cdn',
  store: 'public-code',
  intent: 'read',
  connector: { transport: 'web', url: 'https://cdn.example/' },
};

describe('StoreError hierarchy', () => {
  it('all store errors extend StoreError and AppError with stable tags', () => {
    const opError = new StoreOpError(webConnector, 'put');
    expect(opError).toBeInstanceOf(StoreError);
    expect(opError).toBeInstanceOf(AppError);
    expect(AppError.isAppError<StoreOpError>(opError, 'STORE_OP_UNSUPPORTED')).toBe(true);
    expect(opError.status).toBe(400);

    const capError = new CapabilityError('denied');
    expect(capError).toBeInstanceOf(StoreError);
    expect(capError).toBeInstanceOf(AppError);
    expect(AppError.isAppError<CapabilityError>(capError, 'STORE_CAPABILITY_DENIED')).toBe(true);
    expect(capError.status).toBe(403);

    const listError = new StoreListError('content', 'pages/', 503);
    expect(listError).toBeInstanceOf(StoreError);
    expect(AppError.isAppError<StoreListError>(listError, 'STORE_LIST_FAILED')).toBe(true);
    expect(listError.message).toBe('provider "content": list pages/ failed (503)');

    const notGranted = new StoreCapabilityNotGrantedError('content', 'STORE_0');
    expect(notGranted).toBeInstanceOf(StoreError);
    expect(AppError.isAppError<StoreCapabilityNotGrantedError>(notGranted, 'STORE_CAPABILITY_NOT_GRANTED')).toBe(true);

    const presignError = new StorePresignError(99_999, 3600);
    expect(presignError).toBeInstanceOf(StoreError);
    expect(AppError.isAppError<StorePresignError>(presignError, 'STORE_PRESIGN_INVALID')).toBe(true);
  });

  it('ConnectorHandle.list throws StoreListError on non-OK HTTP responses', async () => {
    const s3: IStoreConnector = {
      name: 'content',
      store: 'content',
      intent: 'read',
      connector: { transport: 's3', endpoint: 'https://s3.example/', bucket: 'b' },
    };
    const handle = new ConnectorHandle(s3, () => Promise.resolve(new Response('nope', { status: 503 })));
    await expect(handle.list('pages/')).rejects.toBeInstanceOf(StoreListError);
  });

  it('ConnectorHandle throws StoreCapabilityNotGrantedError when capability stub is missing', () => {
    const cap: IStoreConnector = {
      name: 'content',
      store: 'content',
      intent: 'read',
      connector: { transport: 'capability', binding: 'STORE_9' },
    };
    expect(() => new ConnectorHandle(cap).get('pages/a.json')).toThrow(StoreCapabilityNotGrantedError);
  });

  it('presignUrl throws StorePresignError when expiry is out of bounds', async () => {
    await expect(
      presignUrl({
        method: 'PUT',
        url: 'https://r2.example/b/k',
        credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
        expiresSeconds: 0,
      }),
    ).rejects.toBeInstanceOf(StorePresignError);
  });
});
