import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEmbeddedTelemetry } from './telemetry.mjs';

const env = {
  MOSETTA_EMBEDDED_TELEMETRY: '1',
  TELEMETRY_INGEST_URL: 'http://127.0.0.1:9100',
  TELEMETRY_INGEST_SECRET: 'test',
  CLICKHOUSE_URL: 'http://analytics.invalid',
};

test('external telemetry needs no local module and embedded mode requires loopback and storage', async () => {
  const unexpected = () => assert.fail('Unexpected module load');
  assert.equal(await startEmbeddedTelemetry({}, {}, unexpected), undefined);
  assert.equal(await startEmbeddedTelemetry({ MOSETTA_EMBEDDED_TELEMETRY: '0' }, {}, unexpected), undefined);
  for (const property of ['TELEMETRY_INGEST_SECRET', 'CLICKHOUSE_URL', 'TELEMETRY_INGEST_URL']) {
    await assert.rejects(startEmbeddedTelemetry({ ...env, [property]: '' }, {}, unexpected), /configuration/);
  }
  await assert.rejects(startEmbeddedTelemetry({ ...env, TELEMETRY_INGEST_URL: 'http://external.invalid' }, {}, unexpected), /configuration/);
  await assert.rejects(startEmbeddedTelemetry(env, {}, async () => ({})), /module/);
});

test('the trusted collector owns state and credentials while the worker gets only source and an envelope', async () => {
  const source = 'export default { fetch() { return new Response() } }';
  const loader = {
    get(name, factory) {
      assert.equal(name, 'sys:telemetry:normalize');
      assert.deepEqual(factory(), {
        compatibilityDate: '2026-09-01', globalOutbound: null,
        mainModule: 'batch.js', modules: { 'batch.js': source },
      });
      return { getEntrypoint(...args) {
        assert.deepEqual(args, []);
        return { fetch: async request => new Response(await request.text()) };
      } };
    },
  };
  const instance = { close() {} };
  const result = await startEmbeddedTelemetry(env, loader, async () => ({
    batchWorkerSource: source,
    async startCollector(settings, dispatch) {
      assert.equal(settings.TELEMETRY_INGEST_SECRET, 'test');
      const response = await dispatch(new Request('https://telemetry.invalid/batch', { method: 'POST', body: 'probe' }));
      assert.equal(await response.text(), 'probe');
      return instance;
    },
  }));
  assert.equal(result, instance);
});
