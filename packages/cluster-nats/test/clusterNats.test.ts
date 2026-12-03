import { describe, expect, it, vi } from 'vitest';
import {
  NatsClusterBus,
  NatsJetStreamKv,
  NatsProtocolError,
  NatsRateLimiter,
  NatsTimeoutError,
  NatsValidationError,
  NatsWireEncoder,
  NatsWireParser,
  NatsWsClient,
} from '../src/index';
import type { INatsWebSocketLike } from '../src/index';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function subjectMatches(pattern: string, subject: string): boolean {
  if (pattern === subject) return true;
  const p = pattern.split('.');
  const s = subject.split('.');
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '>') return true;
    if (i >= s.length) return false;
    if (p[i] !== '*' && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

interface IMockServerSub {
  readonly socket: MockNatsSocket;
  readonly subject: string;
  readonly sid: string;
}

class MockNatsSocket implements INatsWebSocketLike {
  readyState = 0;

  binaryType = 'arraybuffer';

  onopen: ((event: unknown) => void) | null = null;

  onmessage: ((event: { readonly data: unknown }) => void) | null = null;

  onerror: ((event: unknown) => void) | null = null;

  onclose: ((event: unknown) => void) | null = null;

  readonly sent: Uint8Array[] = [];

  constructor(private readonly broker: MockNatsBroker, readonly url: string) {
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
      this.receive(ENCODER.encode('INFO {"server_id":"mock-1","version":"2.10.0","headers":true,"jetstream":true}\r\n'));
    });
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    const bytes = data instanceof Uint8Array
      ? data
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ENCODER.encode(data);
    this.sent.push(bytes);
    this.broker.onClientFrame(this, bytes);
  }

  receive(bytes: Uint8Array): void {
    if (this.readyState !== 1) return;
    this.onmessage?.({ data: bytes });
  }

  drop(): void {
    this.readyState = 3;
    this.broker.removeSocket(this);
    this.onclose?.({});
  }

  close(): void {
    this.readyState = 3;
    this.broker.removeSocket(this);
    this.onclose?.({});
  }
}

class MockNatsBroker {
  readonly subs: IMockServerSub[] = [];

  readonly sockets = new Set<MockNatsSocket>();

  readonly connectPayloads: Array<Record<string, unknown>> = [];

  readonly kvBuckets = new Map<string, Map<string, { value: Uint8Array; seq: number; deleted?: boolean }>>();

  private seq = 0;

  requiredToken?: string;

  factory = (url: string): INatsWebSocketLike => {
    const socket = new MockNatsSocket(this, url);
    this.sockets.add(socket);
    return socket;
  };

  removeSocket(socket: MockNatsSocket): void {
    this.sockets.delete(socket);
    for (let i = this.subs.length - 1; i >= 0; i--) {
      if (this.subs[i].socket === socket) this.subs.splice(i, 1);
    }
  }

  onClientFrame(socket: MockNatsSocket, raw: Uint8Array): void {
    const text = DECODER.decode(raw);
    const crlf = text.indexOf('\r\n');
    if (crlf < 0) return;
    const head = text.slice(0, crlf);
    if (head.startsWith('CONNECT ')) {
      const payload = JSON.parse(head.slice(8)) as Record<string, unknown>;
      this.connectPayloads.push(payload);
      if (this.requiredToken && payload.auth_token !== this.requiredToken) {
        socket.receive(ENCODER.encode('-ERR \'Authorization Violation\'\r\n'));
        socket.drop();
      }
      return;
    }
    if (head === 'PING') {
      socket.receive(ENCODER.encode('PONG\r\n'));
      return;
    }
    if (head === 'PONG') return;
    if (head.startsWith('SUB ')) {
      const parts = head.split(' ');
      const subject = parts[1];
      const sid = parts[parts.length - 1];
      this.subs.push({ socket, subject, sid });
      return;
    }
    if (head.startsWith('UNSUB ')) {
      const sid = head.split(' ')[1];
      const idx = this.subs.findIndex((s) => s.socket === socket && s.sid === sid);
      if (idx >= 0) this.subs.splice(idx, 1);
      return;
    }
    if (head.startsWith('PUB ') || head.startsWith('HPUB ')) {
      this.handlePub(head, raw.subarray(crlf + 2));
    }
  }

  private handlePub(head: string, rest: Uint8Array): void {
    const isHdr = head.startsWith('HPUB ');
    const parts = head.split(' ');
    const subject = parts[1];
    const hasReply = isHdr ? parts.length === 5 : parts.length === 4;
    const reply = hasReply ? parts[2] : undefined;
    const hdrLen = isHdr ? Number(parts[hasReply ? 3 : 2]) : 0;
    const totalLen = Number(parts[parts.length - 1]);
    const hdrBytes = rest.subarray(0, hdrLen);
    const payload = rest.subarray(hdrLen, totalLen);

    if (reply && this.handleJetStream(subject, reply, hdrBytes, payload)) {
      return;
    }

    for (const sub of [...this.subs]) {
      if (!subjectMatches(sub.subject, subject)) continue;
      if (isHdr) {
        const line = reply
          ? `HMSG ${subject} ${sub.sid} ${reply} ${hdrLen} ${totalLen}\r\n`
          : `HMSG ${subject} ${sub.sid} ${hdrLen} ${totalLen}\r\n`;
        const msg = concat(ENCODER.encode(line), hdrBytes, payload, ENCODER.encode('\r\n'));
        sub.socket.receive(msg);
      } else {
        const line = reply
          ? `MSG ${subject} ${sub.sid} ${reply} ${payload.byteLength}\r\n`
          : `MSG ${subject} ${sub.sid} ${payload.byteLength}\r\n`;
        const msg = concat(ENCODER.encode(line), payload, ENCODER.encode('\r\n'));
        sub.socket.receive(msg);
      }
    }
  }

  private handleJetStream(subject: string, reply: string, hdrBytes: Uint8Array, payload: Uint8Array): boolean {
    if (subject.startsWith('$JS.API.STREAM.CREATE.KV_')) {
      const bucket = subject.slice('$JS.API.STREAM.CREATE.KV_'.length);
      if (!this.kvBuckets.has(bucket)) this.kvBuckets.set(bucket, new Map());
      this.deliverReply(reply, ENCODER.encode(JSON.stringify({ did_create: true })));
      return true;
    }
    if (subject.startsWith('$JS.API.DIRECT.GET.KV_')) {
      const tail = subject.slice('$JS.API.DIRECT.GET.KV_'.length);
      const sep = tail.indexOf('.$KV.');
      const bucket = tail.slice(0, sep);
      const key = tail.slice(sep + 5 + bucket.length + 1);
      const entry = this.kvBuckets.get(bucket)?.get(key);
      if (!entry) {
        this.deliverHeaderReply(reply, 'NATS/1.0 404 Message Not Found\r\n\r\n', new Uint8Array(0));
        return true;
      }
      const hdr = entry.deleted
        ? `NATS/1.0\r\nNats-Sequence: ${entry.seq}\r\nKV-Operation: DEL\r\n\r\n`
        : `NATS/1.0\r\nNats-Sequence: ${entry.seq}\r\n\r\n`;
      this.deliverHeaderReply(reply, hdr, entry.value);
      return true;
    }
    if (subject.startsWith('$KV.')) {
      const rest = subject.slice(4);
      const dot = rest.indexOf('.');
      const bucket = rest.slice(0, dot);
      const key = rest.slice(dot + 1);
      let store = this.kvBuckets.get(bucket);
      if (!store) {
        store = new Map();
        this.kvBuckets.set(bucket, store);
      }
      const hdrText = DECODER.decode(hdrBytes);
      const expectedMatch = /Nats-Expected-Last-Subject-Sequence:\s*(\d+)/.exec(hdrText);
      const current = store.get(key);
      if (expectedMatch) {
        const expected = Number(expectedMatch[1]);
        const currentSeq = current ? current.seq : 0;
        if (currentSeq !== expected) {
          this.deliverReply(reply, ENCODER.encode(JSON.stringify({ error: { code: 400, err_code: 10071, description: 'wrong last sequence' } })));
          return true;
        }
      }
      const isDel = /KV-Operation:\s*DEL/.test(hdrText);
      this.seq += 1;
      store.set(key, { value: payload.slice(), seq: this.seq, deleted: isDel });
      this.deliverReply(reply, ENCODER.encode(JSON.stringify({ stream: `KV_${bucket}`, seq: this.seq })));
      return true;
    }
    return false;
  }

  private deliverReply(reply: string, payload: Uint8Array): void {
    for (const sub of [...this.subs]) {
      if (!subjectMatches(sub.subject, reply)) continue;
      const line = `MSG ${reply} ${sub.sid} ${payload.byteLength}\r\n`;
      sub.socket.receive(concat(ENCODER.encode(line), payload, ENCODER.encode('\r\n')));
    }
  }

  private deliverHeaderReply(reply: string, headers: string, payload: Uint8Array): void {
    const hdrBytes = ENCODER.encode(headers);
    const total = hdrBytes.byteLength + payload.byteLength;
    for (const sub of [...this.subs]) {
      if (!subjectMatches(sub.subject, reply)) continue;
      const line = `HMSG ${reply} ${sub.sid} ${hdrBytes.byteLength} ${total}\r\n`;
      sub.socket.receive(concat(ENCODER.encode(line), hdrBytes, payload, ENCODER.encode('\r\n')));
    }
  }
}

describe('@mosetta/cluster-nats', () => {
  it('parses fragmented MSG, HMSG, INFO, PING, and -ERR frames accurately', () => {
    const parser = new NatsWireParser();
    const raw = concat(
      ENCODER.encode('INFO {"server_id":"s1"}\r\n'),
      ENCODER.encode('PING\r\n'),
      ENCODER.encode('MSG demo.a 1 5\r\nhello\r\n'),
      ENCODER.encode('HMSG demo.b 2 24 27\r\nNATS/1.0\r\nX-Test: ok\r\n\r\n123\r\n'),
      ENCODER.encode('-ERR \'Stale Connection\'\r\n'),
    );

    // Feed 3 bytes at a time to verify incremental reassembly across arbitrary boundaries.
    const frames = [];
    for (let i = 0; i < raw.byteLength; i += 3) {
      frames.push(...parser.push(raw.subarray(i, i + 3)));
    }

    expect(frames).toHaveLength(5);
    expect(frames[0]).toEqual({ type: 'INFO', info: { server_id: 's1' } });
    expect(frames[1]).toEqual({ type: 'PING' });
    expect(frames[2].type).toBe('MSG');
    if (frames[2].type === 'MSG') {
      expect(frames[2].message.subject).toBe('demo.a');
      expect(DECODER.decode(frames[2].message.payload)).toBe('hello');
    }
    expect(frames[3].type).toBe('MSG');
    if (frames[3].type === 'MSG') {
      expect(frames[3].message.headers).toEqual({ 'X-Test': 'ok' });
      expect(DECODER.decode(frames[3].message.payload)).toBe('123');
    }
    expect(frames[4]).toEqual({ type: 'ERR', error: 'Stale Connection' });
  });

  it('rejects invalid URLs, subjects, and header newlines', () => {
    expect(() => new NatsWsClient({ url: 'http://nats:8080' })).toThrow(NatsValidationError);
    expect(() => NatsWireEncoder.pub('bad subject', new Uint8Array())).toThrow(NatsValidationError);
    expect(() => NatsWireEncoder.pub('ok', new Uint8Array(), { headers: { 'X-Bad': 'a\r\nb' } })).toThrow(NatsValidationError);
  });

  it('authenticates with auth_token, supports flush/pub/sub, and reconnects with resubscription', async () => {
    const broker = new MockNatsBroker();
    broker.requiredToken = 'secret-cluster-token';

    const clientA = new NatsWsClient({
      url: 'ws://nats.internal:8080',
      authToken: 'secret-cluster-token',
      name: 'node-a',
      reconnectDelayMs: 50,
      webSocketFactory: broker.factory,
    });
    const clientB = new NatsWsClient({
      url: 'ws://nats.internal:8080',
      authToken: 'secret-cluster-token',
      name: 'node-b',
      reconnectDelayMs: 50,
      webSocketFactory: broker.factory,
    });

    const received: string[] = [];
    clientB.subscribe('events.*', (msg) => {
      received.push(`${msg.subject}:${DECODER.decode(msg.payload)}`);
    });

    await Promise.all([clientA.connect(), clientB.connect()]);
    await clientA.flush();
    expect(broker.connectPayloads.every((p) => p.auth_token === 'secret-cluster-token')).toBe(true);

    expect(clientA.publish('events.one', 'first')).toBe(true);
    await clientB.flush();
    expect(received).toEqual(['events.one:first']);

    // Drop clientB's socket and verify automatic reconnect + re-subscribe.
    for (const s of [...broker.sockets]) {
      if (s.sent.some((b) => DECODER.decode(b).includes('node-b'))) s.drop();
    }
    await new Promise((r) => setTimeout(r, 80));
    await clientB.connect();

    clientA.publish('events.two', 'after-reconnect');
    await clientB.flush();
    expect(received).toEqual(['events.one:first', 'events.two:after-reconnect']);

    // Reject unauthorized token with NatsProtocolError.
    const badClient = new NatsWsClient({
      url: 'ws://nats.internal:8080',
      authToken: 'wrong-token',
      webSocketFactory: broker.factory,
    });
    await expect(badClient.connect()).rejects.toBeInstanceOf(NatsProtocolError);

    clientA.close();
    clientB.close();
    badClient.close();
  });

  it('delivers typed NatsClusterBus messages to peer nodes while filtering self', async () => {
    const broker = new MockNatsBroker();
    const client1 = new NatsWsClient({ url: 'ws://nats:8080', webSocketFactory: broker.factory });
    const client2 = new NatsWsClient({ url: 'ws://nats:8080', webSocketFactory: broker.factory });
    const bus1 = new NatsClusterBus({ client: client1, nodeId: 'vps-1' });
    const bus2 = new NatsClusterBus({ client: client2, nodeId: 'vps-2' });

    const seen1: string[] = [];
    const seen2: string[] = [];
    bus1.subscribe<{ subdomain: string }>('cache.project.invalidate', (p) => {
      seen1.push(p.subdomain);
    });
    bus2.subscribe<{ subdomain: string }>('cache.project.invalidate', (p) => {
      seen2.push(p.subdomain);
    });

    await Promise.all([client1.connect(), client2.connect()]);
    bus1.publish('cache.project.invalidate', { subdomain: 'demo-site' });
    await Promise.all([client1.flush(), client2.flush()]);

    expect(seen1).toEqual([]);
    expect(seen2).toEqual(['demo-site']);

    client1.close();
    client2.close();
  });

  it('keeps foreground pruning bounded for 10,000 active cluster keys', async () => {
    const bus = { subscribe: () => ({ unsubscribe() {} }), publish() {} };
    const limiter = new NatsRateLimiter({ bus, limit: 1, maxKeys: 10_000, pruneInterval: 1, now: () => 10_000 });
    const fullSweep = vi.spyOn(limiter, 'prune');
    for (let n = 0; n < 10_100; n++) await limiter.limit({ key: 'key-' + n });
    expect(limiter.size).toBe(10_000);
    expect((await limiter.limit({ key: 'key-10099' })).success).toBe(false);
    expect(fullSweep).not.toHaveBeenCalled();
    limiter.dispose();
  });

  it('enforces a shared sliding-window limit across 2 nodes and degrades gracefully when offline', async () => {
    const broker = new MockNatsBroker();
    let now = 10_000;
    const client1 = new NatsWsClient({ url: 'ws://nats:8080', webSocketFactory: broker.factory });
    const client2 = new NatsWsClient({ url: 'ws://nats:8080', webSocketFactory: broker.factory });
    const bus1 = new NatsClusterBus({ client: client1, nodeId: 'vps-1', now: () => now });
    const bus2 = new NatsClusterBus({ client: client2, nodeId: 'vps-2', now: () => now });

    const rl1 = new NatsRateLimiter({ bus: bus1, limit: 3, periodMs: 60_000, now: () => now });
    const rl2 = new NatsRateLimiter({ bus: bus2, limit: 3, periodMs: 60_000, now: () => now });
    await Promise.all([client1.connect(), client2.connect()]);

    // 2 hits on node 1 + 1 hit on node 2 reaches shared cluster limit of 3.
    expect((await rl1.limit({ key: 'ip:1.2.3.4' })).success).toBe(true);
    expect((await rl1.limit({ key: 'ip:1.2.3.4' })).success).toBe(true);
    await client2.flush();
    expect((await rl2.limit({ key: 'ip:1.2.3.4' })).success).toBe(true);
    await client1.flush();

    // 4th hit is rejected on both nodes.
    expect((await rl1.limit({ key: 'ip:1.2.3.4' })).success).toBe(false);
    expect((await rl2.limit({ key: 'ip:1.2.3.4' })).success).toBe(false);

    // Advance past sliding window -> allowed again even if NATS disconnects.
    client1.close();
    now += 61_000;
    expect((await rl1.limit({ key: 'ip:1.2.3.4' })).success).toBe(true);

    rl1.dispose();
    rl2.dispose();
    client2.close();
  });

  it('supports JetStream KV bucket creation, get/put, atomic CAS create/update, and delete', async () => {
    const broker = new MockNatsBroker();
    const client = new NatsWsClient({ url: 'ws://nats:8080', webSocketFactory: broker.factory });
    const kv = new NatsJetStreamKv(client, 'mosetta_locks');

    await kv.ensureBucket({ replicas: 1, maxAgeMs: 30_000 });
    expect(await kv.get('site.demo')).toBeNull();

    const rev1 = await kv.create('site.demo', 'owner-1');
    expect(rev1).toBe(1);
    expect(await kv.create('site.demo', 'owner-2')).toBeNull();

    const entry = await kv.get('site.demo');
    expect(entry?.revision).toBe(1);
    expect(DECODER.decode(entry!.value)).toBe('owner-1');

    expect(await kv.update('site.demo', 'owner-2', 999)).toBeNull();
    const rev2 = await kv.update('site.demo', 'owner-2', 1);
    expect(rev2).toBe(2);

    await kv.delete('site.demo');
    expect(await kv.get('site.demo')).toBeNull();

    // Request timeout check.
    await expect(client.request('no.listener', 'x', { timeoutMs: 50 })).rejects.toBeInstanceOf(NatsTimeoutError);
    client.close();
  });
});
