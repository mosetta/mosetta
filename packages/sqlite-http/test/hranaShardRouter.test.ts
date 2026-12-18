import { describe, expect, it } from 'vitest';
import { HranaNamespacePool, HranaShardRouter, SqliteValidationError } from '../src/index';

describe('HranaShardRouter & sharded HranaNamespacePool', () => {
  it('deterministically distributes project IDs across shards and respects explicit overrides', () => {
    const router = new HranaShardRouter({
      shards: [
        { id: 'vps-1', url: 'http://10.10.0.1:8080', adminUrl: 'http://10.10.0.1:8081' },
        { id: 'vps-2', url: 'http://10.10.0.2:8080', adminUrl: 'http://10.10.0.2:8081' },
      ],
      overrides: { 'pinned-project': 'vps-2' },
    });

    expect(router.shardFor('pinned-project').id).toBe('vps-2');
    const seen = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const a = router.shardFor(`proj-${i}`).id;
      const b = router.shardFor(`proj-${i}`).id;
      expect(a).toBe(b);
      seen.add(a);
    }
    expect(seen.size).toBe(2);
  });

  it('parses SQLD_SHARDS from JSON arrays and comma-separated url|adminUrl strings', () => {
    expect(HranaShardRouter.parse('')).toBeNull();
    const csv = HranaShardRouter.parse('http://10.10.0.1:8082|http://10.10.0.1:8081, http://10.10.0.2:8082|http://10.10.0.2:8081');
    expect(csv?.shards).toHaveLength(2);
    expect(csv?.shards[0].adminUrl).toBe('http://10.10.0.1:8081');

    const json = HranaShardRouter.parse(JSON.stringify([
      { id: 'a', url: 'http://a:8082', namespaceMode: 'path', adminUrl: 'http://a:8081' },
    ]));
    expect(json?.shards[0].id).toBe('a');
    expect(() => HranaShardRouter.parse('[invalid')).toThrow(SqliteValidationError);
  });

  it('provisions and queries each project on its assigned shard endpoint', async () => {
    const router = new HranaShardRouter({
      shards: [
        { id: 's1', url: 'http://shard1:8082', namespaceMode: 'path', adminUrl: 'http://shard1:8081' },
        { id: 's2', url: 'http://shard2:8082', namespaceMode: 'path', adminUrl: 'http://shard2:8081' },
      ],
      overrides: { alpha: 's1', beta: 's2' },
    });

    const calls: string[] = [];
    const fetchMock: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url.includes('/v1/namespaces/')) {
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      return Promise.resolve(Response.json({
        baton: null,
        base_url: null,
        results: [
          { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } } },
          { type: 'ok', response: { type: 'execute', result: { cols: [{ name: 'v' }], rows: [[{ type: 'integer', value: '1' }]], affected_row_count: 0, last_insert_rowid: null } } },
          { type: 'ok', response: { type: 'close' } },
        ],
      }));
    };

    const pool = new HranaNamespacePool({ shardRouter: router, namespacePrefix: 'app-', fetchImpl: fetchMock });
    const rpcA = await pool.ensureRpcFor('alpha');
    await rpcA.query('SELECT 1', []);
    const rpcB = await pool.ensureRpcFor('beta');
    await rpcB.query('SELECT 1', []);

    expect(calls).toEqual([
      'http://shard1:8081/v1/namespaces/app-alpha/create',
      'http://shard1:8082/ns/app-alpha/v2/pipeline',
      'http://shard2:8081/v1/namespaces/app-beta/create',
      'http://shard2:8082/ns/app-beta/v2/pipeline',
    ]);
  });

  it.each([204, 404])('evicts only the deleted shard namespace on HTTP %i', async (status) => {
    const router = new HranaShardRouter({
      shards: [
        { id: 'a', url: 'http://a:8080', adminUrl: 'http://a:8081', adminAuthToken: 'shard' },
        { id: 'b', url: 'http://b:8080', adminUrl: 'http://b:8081' },
      ],
      overrides: { site: 'a', neighbour: 'b' },
    });
    const calls: string[] = [];
    const pool = new HranaNamespacePool({
      shardRouter: router, namespacePrefix: 'internal-', adminAuthToken: 'fallback',
      fetchImpl: (input, init) => {
        const req = new Request(input, init);
        calls.push(req.method + ' ' + req.url);
        if (req.method === 'DELETE') expect(req.headers.get('authorization')).toBe('Bearer shard');
        return Promise.resolve(new Response(null, { status: req.method === 'DELETE' ? status : 200 }));
      },
    });
    const neighbour = await pool.ensureRpcFor('neighbour');
    const first = pool.ensureRpcFor('site');
    await pool.deleteNamespace('site');
    expect(await pool.ensureRpcFor('site')).not.toBe(await first);
    expect(await pool.ensureRpcFor('neighbour')).toBe(neighbour);
    expect(calls).toEqual([
      'POST http://b:8081/v1/namespaces/internal-neighbour/create',
      'POST http://a:8081/v1/namespaces/internal-site/create',
      'DELETE http://a:8081/v1/namespaces/internal-site',
      'POST http://a:8081/v1/namespaces/internal-site/create',
    ]);
  });
});
