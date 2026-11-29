import { NatsProtocolError, NatsValidationError } from './errors';
import type { NatsWsClient } from './natsWsClient';

export interface INatsKvBucketOptions {
  readonly maxAgeMs?: number;
  readonly replicas?: number;
  readonly history?: number;
  readonly storage?: 'file' | 'memory';
}

export interface INatsKvEntry {
  readonly key: string;
  readonly value: Uint8Array;
  readonly revision: number;
}

interface IJetStreamAck {
  readonly seq?: number;
  readonly error?: { readonly code?: number; readonly err_code?: number; readonly description?: string };
}

const BUCKET_RE = /^[a-zA-Z0-9_-]+$/;
const KEY_RE = /^[a-zA-Z0-9._/-]+$/;
const DECODER = new TextDecoder();

function assertBucket(bucket: string): void {
  if (!bucket || !BUCKET_RE.test(bucket)) {
    throw new NatsValidationError(`Invalid JetStream KV bucket name: ${JSON.stringify(bucket)}`, 'bucket');
  }
}

function assertKey(key: string): void {
  if (!key || !KEY_RE.test(key)) {
    throw new NatsValidationError(`Invalid JetStream KV key: ${JSON.stringify(key)}`, 'key');
  }
}

/**
 * Lightweight JetStream Key-Value client over `NatsWsClient` request-reply APIs.
 * Supports bucket creation, atomic CAS (`create` / `update`), reads, and tombstones.
 */
export class NatsJetStreamKv {
  readonly bucket: string;

  private readonly client: NatsWsClient;

  private readonly timeoutMs?: number;

  constructor(client: NatsWsClient, bucket: string, options?: { readonly timeoutMs?: number }) {
    assertBucket(bucket);
    this.client = client;
    this.bucket = bucket;
    this.timeoutMs = options?.timeoutMs;
  }

  async ensureBucket(options: INatsKvBucketOptions = {}): Promise<void> {
    const stream = `KV_${this.bucket}`;
    const config = {
      name: stream,
      subjects: [`$KV.${this.bucket}.>`],
      allow_rollup_hdrs: true,
      allow_direct: true,
      deny_delete: true,
      discard: 'new',
      max_msgs_per_subject: Math.max(1, options.history ?? 1),
      num_replicas: Math.max(1, options.replicas ?? 1),
      storage: options.storage ?? 'file',
      ...(options.maxAgeMs ? { max_age: options.maxAgeMs * 1_000_000 } : {}),
    };
    const msg = await this.client.request(`$JS.API.STREAM.CREATE.${stream}`, JSON.stringify(config), {
      timeoutMs: this.timeoutMs,
    });
    const parsed = JSON.parse(DECODER.decode(msg.payload)) as IJetStreamAck;
    if (parsed.error && parsed.error.err_code !== 10058) {
      throw new NatsProtocolError(`JetStream KV bucket "${this.bucket}" create failed: ${parsed.error.description ?? parsed.error.code}`);
    }
  }

  async get(key: string): Promise<INatsKvEntry | null> {
    assertKey(key);
    const subject = `$JS.API.DIRECT.GET.KV_${this.bucket}.$KV.${this.bucket}.${key}`;
    const msg = await this.client.request(subject, new Uint8Array(0), { timeoutMs: this.timeoutMs });
    const status = msg.headers?.['Nats-Status'] ?? '';
    if (status.startsWith('404')) return null;
    if (msg.headers?.['KV-Operation'] === 'DEL' || msg.headers?.['KV-Operation'] === 'PURGE') return null;
    const rev = Number(msg.headers?.['Nats-Sequence'] ?? '0');
    return { key, value: msg.payload, revision: Number.isFinite(rev) ? rev : 0 };
  }

  async put(key: string, value: Uint8Array | string): Promise<number> {
    return this.write(key, value);
  }

  /** Atomically creates `key` only if it does not yet exist (`expectedLastSubjectSeq = 0`). Returns revision or `null` on conflict. */
  async create(key: string, value: Uint8Array | string): Promise<number | null> {
    return this.writeCas(key, value, 0);
  }

  /** Atomically updates `key` only if its current revision matches `expectedRevision`. Returns new revision or `null` on conflict. */
  async update(key: string, value: Uint8Array | string, expectedRevision: number): Promise<number | null> {
    return this.writeCas(key, value, expectedRevision);
  }

  async delete(key: string): Promise<number> {
    return this.write(key, new Uint8Array(0), { 'KV-Operation': 'DEL' });
  }

  private async write(
    key: string,
    value: Uint8Array | string,
    headers?: Readonly<Record<string, string>>,
  ): Promise<number> {
    assertKey(key);
    const msg = await this.client.request(`$KV.${this.bucket}.${key}`, value, {
      timeoutMs: this.timeoutMs,
      headers,
    });
    const ack = JSON.parse(DECODER.decode(msg.payload)) as IJetStreamAck;
    if (ack.error) {
      throw new NatsProtocolError(`JetStream KV write failed for "${key}": ${ack.error.description ?? ack.error.code}`);
    }
    return ack.seq ?? 0;
  }

  private async writeCas(key: string, value: Uint8Array | string, expectedSeq: number): Promise<number | null> {
    assertKey(key);
    const msg = await this.client.request(`$KV.${this.bucket}.${key}`, value, {
      timeoutMs: this.timeoutMs,
      headers: { 'Nats-Expected-Last-Subject-Sequence': String(expectedSeq) },
    });
    const ack = JSON.parse(DECODER.decode(msg.payload)) as IJetStreamAck;
    if (ack.error) {
      if (ack.error.err_code === 10071) return null;
      throw new NatsProtocolError(`JetStream KV CAS failed for "${key}": ${ack.error.description ?? ack.error.code}`);
    }
    return ack.seq ?? 0;
  }
}
