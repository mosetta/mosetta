import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDevRuntime } from '../src/dev-runtime';

const artifact = '@example/ui@1.2.3/card/card.component.js.map';
const source = '{"version":3,"sources":["card.tsx"],"mappings":"AAAA"}';
const route = '/v1/internal/source-map';
const token = 'local-only-source-map-key-for-test';

afterEach(() => vi.unstubAllEnvs());

describe('private artifact maps in local development', () => {
  it('requires a service credential for a single private map in this project and release', async () => {
    vi.stubEnv('SOURCE_MAP_TOKEN', token);
    const runtime = await createMemoryDevRuntime({
      origin: 'http://127.0.0.1',
      files: { ['private/' + artifact]: source, ['public/' + artifact]: 'public' },
    });
    try {
      const path = (key = artifact, projectId = 'dev') => route + '?' + new URLSearchParams({ projectId, artifact: key }).toString();
      const headers = { authorization: 'Bearer ' + token };
      expect((await runtime.fetch(path())).status).toBe(403);
      expect((await runtime.fetch(path(), { headers: { authorization: 'Bearer wrong' } })).status).toBe(403);
      expect((await runtime.fetch(path(), { method: 'POST', headers })).status).toBe(405);
      expect((await runtime.fetch(path(artifact, 'sibling'), { headers })).status).toBe(404);
      expect((await runtime.fetch(path(artifact.replace('1.2.3', '2.0.0')), { headers })).status).toBe(404);
      for (const invalid of ['../' + artifact, artifact + '/../../config.js.map', 'manifest.json', 'server.mjs']) {
        expect((await runtime.fetch(path(invalid), { headers })).status).toBe(400);
      }
      expect((await runtime.fetch(path() + '&artifact=other.js.map', { headers })).status).toBe(400);
      const response = await runtime.fetch(path(), { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.text()).toBe(source);
      expect((await runtime.fetch('/private/' + artifact)).status).toBe(403);
      expect((await runtime.fetch('/__mosetta_s3__/private-code/' + artifact)).status).toBe(403);
      vi.stubEnv('SOURCE_MAP_TOKEN', '');
      expect((await runtime.fetch(path(), { headers })).status).toBe(404);
      expect(await (await runtime.fetch('/private/' + artifact)).text()).toBe(source);
    } finally {
      await runtime.close();
    }
  });
});
