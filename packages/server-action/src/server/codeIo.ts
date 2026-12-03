import type { ICallerFetch } from '../core/core';
import type { IStoreCapability, IPutMeta, IListedObject } from '@mosetta/stores';
import { ServerActionError } from '../errors';

/** A native private binding refuses authority without making its selected credential readable. */
export class CodeIoRefused extends ServerActionError {
  override readonly status: number;

  readonly code: string;

  constructor(status: number, code: string) {
    super({
      appErrorType: code,
      message: 'The code operation was refused',
      status,
      exposure: 'public',
    });
    this.status = status;
    this.code = code;
  }
}

export const CODE_IO_ORIGIN = 'https://code-io.invalid';
export const CODE_IO_ERROR = 'x-mosetta-code-io-error';
export const CODE_IO_META = 'x-mosetta-code-io-meta';

interface ICodeIoCallOptions {
  readonly action: string;
  readonly key: string;
  readonly body?: string | Uint8Array;
  readonly meta?: IPutMeta;
}

function readRefusalCode(value: unknown): string {
  const error = value && typeof value === 'object' && 'error' in value
    ? (value as { readonly error?: unknown }).error
    : null;
  return error && typeof error === 'object' && 'code' in error && typeof (error as { readonly code?: unknown }).code === 'string'
    ? (error as { readonly code: string }).code
    : 'IDENTITY_UNAVAILABLE';
}

/** Portable protocol client; no JWT, SQL, signing key or primary runtime is present here. */
export class CodeIoStore implements IStoreCapability {
  constructor(private readonly port: ICallerFetch, private readonly side: 'public' | 'private') {}

  private async call({ action, key, body, meta }: ICodeIoCallOptions): Promise<Response> {
    const url = new URL('/' + action, CODE_IO_ORIGIN);
    url.searchParams.set('side', this.side);
    url.searchParams.set('key', key);
    const headers = new Headers();
    if (meta) {
      headers.set(
        CODE_IO_META,
        JSON.stringify(meta).replace(/[\u007f-\uffff]/g, (one) => '\\u' + one.charCodeAt(0).toString(16).padStart(4, '0')),
      );
    }
    const payload = body instanceof Uint8Array
      ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer
      : body;
    const method = action === 'put' ? 'POST' : action === 'delete' ? 'DELETE' : 'GET';
    const reply = await this.port.fetch(new Request(url, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    }));
    if (reply.headers.has(CODE_IO_ERROR)) {
      throw new CodeIoRefused(reply.status, readRefusalCode(await reply.json()));
    }
    return reply;
  }

  get(key: string): Promise<Response> {
    return this.call({ action: 'get', key });
  }

  conditionalGet(key: string, etag: string | null): Promise<Response> {
    return this.call({ action: 'conditional', key, meta: etag ? { ifMatch: etag } : {} });
  }

  async list(prefix: string): Promise<IListedObject[]> {
    const result = await this.call({ action: 'list', key: prefix });
    if (!result.ok) throw new CodeIoRefused(result.status, 'STORE_UNAVAILABLE');
    return result.json() as Promise<IListedObject[]>;
  }

  put(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<Response> {
    return this.call({ action: 'put', key, body, meta });
  }

  delete(key: string): Promise<Response> {
    return this.call({ action: 'delete', key });
  }
}

/** Explicit typed settlement commands never grant a generic reserved-path write. */
export class CodeIoSession {
  readonly public: CodeIoStore;

  readonly private: CodeIoStore;

  private readonly port: ICallerFetch;

  constructor(port: ICallerFetch) {
    let pending: Promise<unknown> = Promise.resolve();
    this.port = {
      fetch: (request) => {
        const answer = pending.then(() => port.fetch(request));
        pending = answer.then(() => undefined, () => undefined);
        return answer;
      },
    };
    this.public = new CodeIoStore(this.port, 'public');
    this.private = new CodeIoStore(this.port, 'private');
  }

  private async command(action: 'trace' | 'finish' | 'abandon' | 'indexes', key: string, body?: string): Promise<Response> {
    const url = new URL('/' + action, CODE_IO_ORIGIN);
    url.searchParams.set('side', 'private');
    url.searchParams.set('key', key);
    const reply = await this.port.fetch(new Request(url, {
      method: 'POST',
      ...(body === undefined ? {} : { body }),
    }));
    if (reply.headers.has(CODE_IO_ERROR)) {
      throw new CodeIoRefused(reply.status, readRefusalCode(await reply.json()));
    }
    return reply;
  }

  trace(id: string, record: unknown): Promise<Response> {
    return this.command('trace', `releases/${id}.json`, JSON.stringify(record));
  }

  async prepareIndexes(plan: Readonly<Record<'public' | 'private', { readonly before: string | null; readonly body: string }>>): Promise<void> {
    const response = await this.command('indexes', '', JSON.stringify(plan));
    if (!response.ok) throw new CodeIoRefused(response.status, 'IDENTITY_UNAVAILABLE');
    await response.arrayBuffer();
  }

  async abandon(): Promise<void> {
    const response = await this.command('abandon', '');
    if (!response.ok) throw new CodeIoRefused(response.status, 'IDENTITY_UNAVAILABLE');
    await response.arrayBuffer();
  }

  async finish(): Promise<void> {
    const response = await this.command('finish', '');
    if (!response.ok) throw new CodeIoRefused(response.status, 'IDENTITY_UNAVAILABLE');
    await response.arrayBuffer();
  }
}
