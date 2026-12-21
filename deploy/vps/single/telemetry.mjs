const collectorPath = '/opt/mosetta/collector.mjs';
const workerName = 'sys:telemetry:normalize';

// Keep the optional, separately versioned collector out of standalone and dev bundles.
// The module is supplied by the operator on a read-only mount, never by a project.
export async function startEmbeddedTelemetry(env, loader, load = () => import(collectorPath)) {
  if (!env.MOSETTA_EMBEDDED_TELEMETRY || env.MOSETTA_EMBEDDED_TELEMETRY === '0') return;
  if (env.MOSETTA_EMBEDDED_TELEMETRY !== '1' || env.TELEMETRY_INGEST_URL !== 'http://127.0.0.1:9100'
    || !env.TELEMETRY_INGEST_SECRET?.trim() || !env.CLICKHOUSE_URL?.trim()) {
    throw new Error('Invalid embedded telemetry configuration');
  }

  const { batchWorkerSource, startCollector } = await load();
  if (typeof batchWorkerSource !== 'string' || !batchWorkerSource || typeof startCollector !== 'function') {
    throw new Error('Invalid embedded telemetry module');
  }

  // This key cannot collide with project code or a versioned system action. The module
  // is stateless: the controller owns the queue and live subscriptions across rotations.
  const worker = loader.get(workerName, () => ({
    compatibilityDate: '2026-09-01',
    globalOutbound: null,
    mainModule: 'batch.js',
    modules: { 'batch.js': batchWorkerSource },
  })).getEntrypoint();
  return startCollector(env, request => worker.fetch(request));
}
