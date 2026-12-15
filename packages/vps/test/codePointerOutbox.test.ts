import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlMutableObjects } from '@mosetta/sqlite-http/mutableObjects';
import { NodeSqliteDatabase } from '@mosetta/sqlite-http/node';
import { withMutableObjects } from '../../../deploy/vps/seed-mutable-objects.mjs';
import { CodePointerOutbox } from '../src/codePointerOutbox';

const root = 'projects/outbox/index.json';
const keys = [root, 'projects/outbox/deps/index.json', 'projects/outbox/drafts/pool.json'];
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fixture() {
  const db = new NodeSqliteDatabase();
  cleanup.push(() => db.close());
  const clock = { ms: 1_800_000_000_000 };
  db.raw.function('julianday', (_now) => 2440587.5 + clock.ms / 86400000);
  const errors: Error[] = [];
  const recordings: { path: string; text: string | null; ms: number }[] = [];
  const control: { afterWrite?: () => Promise<void> } = {};
  const create = () => new CodePointerOutbox({
    db, buckets: ['code', 'private'],
    onError: (error) => errors.push(error),
    async write(projection) {
      expect(projection).not.toHaveProperty('ifMatch');
      expect(projection).not.toHaveProperty('ifNoneMatch');
      expect(projection.cacheControl).toBe('no-cache');
      const { bucket, key, body } = projection;
      recordings.push({ path: bucket + '/' + key, text: body ? new TextDecoder().decode(body) : null, ms: clock.ms });
      await control.afterWrite?.();
    },
  });
  const sql = new SqlMutableObjects(db);
  const write = (value: string | null, key = root, bucket = 'code', ifMatch: string | null = null) => sql.write(bucket, key, {
    body: value === null ? null : new TextEncoder().encode(value),
    contentType: null, cacheControl: 'immutable', ifMatch, ifNoneMatch: null,
  }, () => Promise.resolve(new Response(null, { status: 404 })));
  const state = () => db.raw.prepare(
    'SELECT revision, synced_revision, lease_id FROM vps_code_outbox WHERE bucket=? AND object_key=?',
  ).get('code', root);
  return { db, create, control, errors, recordings, write, state, clock };
}

describe('VPS code pointer outbox', () => {
  it('coalesces seed and runtime writes to each pointer while preserving bucket boundaries', async () => {
    const f = fixture();
    const outbox = f.create();
    await outbox.ready();
    const seed = withMutableObjects({ request: () => Promise.resolve(new Response(null, { status: 404 })) }, {
      run: (sql: string, args: unknown[]) => f.db.prepare(sql).bind(...args).run(),
      query: async (sql: string, args: unknown[]) => (await f.db.prepare(sql).bind(...args).all()).results,
    }, { enabled: true, codeBucket: 'code', codePrivateBucket: 'private', projectsBucket: 'projects' });
    for (const bucket of ['code', 'private']) {
      for (const key of keys) {
        expect((await seed.request('PUT', bucket, key, { body: 'seed' })).ok).toBe(true);
        await f.write(bucket, key, bucket);
      }
    }
    await f.write('no', root, 'other');
    await f.write('no', 'projects/site/manifest.json', 'projects');
    await f.write('no', 'projects/site/releases/bindings/index.json');
    await f.write('no', 'projects/site/@scope/pkg@1/index.json');
    await f.write('no', 'projects/site/sources/head.json', 'private');
    await outbox.flush();
    expect(f.recordings).toHaveLength(6);
    for (const bucket of ['code', 'private']) {
      for (const key of keys) expect(f.recordings).toContainEqual({ path: bucket + '/' + key, text: bucket, ms: f.clock.ms });
    }
    expect(f.state()).toMatchObject({ revision: 2, synced_revision: 2 });
    expect(f.errors).toEqual([]);
  });

  it('enqueues only the winning CAS, backfills once and preserves the per-key cooldown across restart', async () => {
    const f = fixture();
    const initial = await f.write('initial');
    const outbox = f.create();
    await outbox.ready();
    await outbox.flush();
    const restarted = f.create();
    await restarted.ready();
    const [a, b] = await Promise.all(['a', 'b'].map((value) => f.write(value, root, 'code', initial!.etag)));
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(f.state()).toMatchObject({ revision: 2, synced_revision: 1 });
    f.clock.ms += 999;
    await restarted.flush();
    expect(f.recordings).toHaveLength(1);
    f.clock.ms += 4;
    await restarted.flush();
    expect(f.recordings[1].text).toBe(a ? 'a' : 'b');
    await f.write(null);
    f.clock.ms += 1003;
    await restarted.flush();
    expect(f.recordings[2].text).toBeNull();
    expect(f.state()).toMatchObject({ revision: 3, synced_revision: 3 });
    expect(f.errors).toEqual([]);
  });

  it('elects a single writer and leaves new commits pending while an old snapshot is publishing', async () => {
    const f = fixture();
    const first = f.create(), second = f.create();
    await first.ready();
    await second.ready();
    await f.write('old');
    const entered = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    f.control.afterWrite = () => {
      entered.resolve();
      return resumed.promise;
    };
    const uploading = first.flush();
    await entered.promise;
    await f.write('second');
    await f.write('third');
    f.clock.ms += 5000;
    await second.flush();
    expect(f.recordings).toHaveLength(1);
    resumed.resolve();
    await uploading;
    expect(f.state()).toMatchObject({ revision: 3, synced_revision: 1 });
    await second.flush();
    expect(f.recordings).toHaveLength(1);
    f.clock.ms += 1003;
    await Promise.all([first.flush(), second.flush()]);
    expect(f.recordings.map((item) => item.text)).toEqual(['old', 'third']);
    expect(f.errors).toEqual([]);
  });

  it('retries the latest revision after a lost response and reclaims an interrupted SQL acknowledgement', async () => {
    const f = fixture();
    const outbox = f.create();
    await outbox.ready();
    f.control.afterWrite = () => Promise.reject(new Error('lost response'));
    await f.write('old');
    await outbox.flush();
    expect(f.errors).toHaveLength(1);
    expect(f.state()).toMatchObject({ revision: 1, synced_revision: 0, lease_id: null });
    await f.write('new');
    f.control.afterWrite = undefined;
    f.clock.ms += 999;
    await outbox.flush();
    expect(f.recordings).toHaveLength(1);
    f.db.raw.exec(`CREATE TRIGGER lose_ack BEFORE UPDATE OF synced_revision ON vps_code_outbox
      BEGIN SELECT RAISE(ABORT, 'ack lost'); END`);
    f.clock.ms += 4;
    await outbox.flush();
    expect(f.errors).toHaveLength(2);
    expect(f.state()?.lease_id).toBeTruthy();
    f.db.raw.exec('DROP TRIGGER lose_ack');
    const restarted = f.create();
    await restarted.ready();
    await restarted.flush();
    expect(f.recordings).toHaveLength(2);
    f.clock.ms += 36_000;
    await restarted.flush();
    await restarted.flush();
    expect(f.recordings.map((item) => item.text)).toEqual(['old', 'new', 'new']);
    expect(f.state()).toMatchObject({ revision: 2, synced_revision: 2, lease_id: null });
  });

  it('rolls back the pointer and the pending row together and drains the next commit in the background', async () => {
    const f = fixture();
    const outbox = f.create();
    await outbox.ready();
    f.db.raw.exec('BEGIN');
    await f.write('uncommitted');
    f.db.raw.exec('ROLLBACK');
    expect(f.state()).toBeUndefined();
    await f.write('accepted');
    outbox.start();
    outbox.start();
    try {
      await vi.waitFor(() => expect(f.recordings).toHaveLength(1), { timeout: 3000 });
    } finally {
      await outbox.stop();
    }
    expect(f.recordings[0].text).toBe('accepted');
    expect(f.errors).toEqual([]);
  });
});
