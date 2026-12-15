import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const STATE = 'meta/state.enc';
const LEASE = 'meta/primary.json';
const TTL = 30000;
const MAGIC = Buffer.from('mosetta-v1');

function key(master, salt) {
  if (!master || master.length < 32) throw new Error('MOSETTA_MASTER_KEY requires at least 32 characters');
  return scryptSync(master, salt, 32);
}

export function seal(master, state) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(master, salt), iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function open(master, blob) {
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Unknown state format');
  const data = blob.subarray(MAGIC.length);
  const cipher = createDecipheriv('aes-256-gcm', key(master, data.subarray(0, 16)), data.subarray(16, 28));
  cipher.setAAD(MAGIC);
  cipher.setAuthTag(data.subarray(28, 44));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(44)), cipher.final()]).toString());
}

async function checked(response) {
  if (!response.ok) throw new Error('State bucket request failed (HTTP ' + response.status + ')');
  return response;
}

export class PassiveState {
  constructor(client, env) {
    this.client = client;
    this.bucket = env.S3_BUCKET_STATE;
    this.master = env.MOSETTA_MASTER_KEY;
    this.nodeId = randomUUID();
  }

  async load() {
    const response = await this.client.get(this.bucket, STATE);
    if (response.status === 404) return null;
    await checked(response);
    return open(this.master, Buffer.from(await response.arrayBuffer()));
  }

  async save(state) {
    const encrypted = seal(this.master, state);
    await checked(await this.client.put(this.bucket, STATE, encrypted));
  }

  async readLease() {
    const response = await this.client.get(this.bucket, LEASE);
    if (response.status === 404) return null;
    await checked(response);
    const current = await response.json();
    if (!current.nodeId || !Number.isSafeInteger(current.expires)) throw new Error('Invalid primary lease');
    return { ...current, etag: response.headers.get('etag') };
  }

  // Check semantics on a disposable key. Some stores accept and silently ignore conditions.
  async supportsCreate() {
    const probe = 'meta/probe-' + this.nodeId;
    const bytes = Buffer.from(this.nodeId);
    await checked(await this.client.put(this.bucket, probe, bytes));
    try {
      await sleep(1050);
      const result = await this.client.put(this.bucket, probe, bytes, { ifNoneMatch: '*' });
      if ([412, 409].includes(result.status)) return true;
      if (!result.ok && ![400, 405, 501].includes(result.status)) await checked(result);
      return false;
    } finally {
      await this.client.delete(this.bucket, probe);
    }
  }

  async writeLease(previous, expires) {
    const condition = !previous ? { ifNoneMatch: '*' } : { ifMatch: previous.etag };
    const body = Buffer.from(JSON.stringify({ nodeId: this.nodeId, expires }));
    const put = (options) => this.client.put(this.bucket, LEASE, body, options);
    let response = await put(this.strict ? condition : {});
    if (this.strict && previous && [400, 405, 501].includes(response.status)) {
      // Preserve atomic create on stores that cannot compare-and-swap a renewal.
      console.warn('S3 lease renewal lacks If-Match. Using nodeId and TTL verification.');
      if ((await this.readLease())?.etag !== previous.etag) throw new Error('Primary lease changed');
      response = await put({});
    }
    await checked(response);
    if (!this.strict) await sleep(350);
    const stored = await this.readLease();
    if (stored?.nodeId !== this.nodeId || stored.expires !== expires) throw new Error('Lost primary lease');
  }

  async acquire(onLost) {
    const current = await this.readLease();
    if (current && current.expires > Date.now()) throw new Error('Another primary holds the S3 lease');
    this.strict = await this.supportsCreate();
    const latest = await this.readLease();
    if (latest?.nodeId !== current?.nodeId || latest?.expires !== current?.expires || latest?.etag !== current?.etag) {
      throw new Error('Another primary changed the S3 lease');
    }
    if (!this.strict) console.warn('S3 lacks atomic conditional create. Soft lease only (nodeId/TTL). Run one primary.');
    if (this.strict && current && !current.etag) throw new Error('Missing lease ETag');
    const expires = Date.now() + TTL;
    await this.writeLease(current, expires);
    this.onLost = onLost;
    this.armDeadline(expires);
    this.active = true;
    const schedule = () => {
      this.timer = setTimeout(() => {
        this.pending = this.heartbeat().then(() => {
          if (this.active) schedule();
        }).catch(() => {
          this.active = false;
          onLost();
        });
      }, TTL / 3);
    };
    schedule();
  }

  // An unresponsive S3 must not keep a writer alive beyond its last confirmed expiry.
  armDeadline(expires) {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(this.onLost, Math.max(0, expires - Date.now() - 3000));
  }

  async heartbeat() {
    const lease = await this.readLease();
    if (lease?.nodeId !== this.nodeId || lease.expires <= Date.now()) throw new Error('Expired primary lease');
    const expires = Date.now() + TTL;
    await this.writeLease(lease, expires);
    this.armDeadline(expires);
  }

  async release() {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.timer);
    await this.pending;
    clearTimeout(this.deadline);
    const lease = await this.readLease();
    if (lease?.nodeId === this.nodeId && lease.expires > Date.now()) await this.writeLease(lease, 0);
  }
}
