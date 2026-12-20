import assert from 'node:assert/strict';
import { WorkerdLoader } from '../src/loader.mjs';

const loader = new WorkerdLoader({
  binary: process.env.MOSETTA_WORKERD_BINARY,
  sha256: process.env.MOSETTA_WORKERD_SHA256,
  processes: 1,
  cpuMs: 100,
  timeoutMs: 10000,
});
try {
  await loader.ready();
  const worker = loader.get('probe', () => ({
    compatibilityDate: '2026-09-01',
    mainModule: 'probe.js',
    modules: {
      'probe.js': `export default { fetch(request) {
        if (request.url.endsWith('/cpu')) { for (;;) {} }
        return new Response('alive');
      } }`,
    },
  })).getEntrypoint();
  const cutoff = await worker.fetch(new Request('https://probe.invalid/cpu'));
  assert.equal(cutoff.status, 546);
  await cutoff.body?.cancel();
  assert.equal(loader.snapshot().cpu, 1);
  assert.equal(await (await worker.fetch(new Request('https://probe.invalid/'))).text(), 'alive');
} finally {
  await loader.dispose();
}
