// A server action executes END-TO-END through the render worker on REAL workerd.
//   browser → POST /api/server-action/<full-id>/<action> → workerd (RenderWorker)
//     → fetch monolith + glue from the PRIVATE provider → env.LOADER isolate → DI-resolve → Zod → run
//     → serialized result. Proves Worker Loader execution, private-namespace read, and the DI/Zod glue.
// Needs real workerd (Worker Loader is workerd-only) — spawns it, so this test is NOT in the node-only run.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStaticProvider } from './harness/staticProvider.mjs';
import { buildRenderWorker } from '../../cli/src/buildWorker.mjs';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd } from '../../cli/src/workerd.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'saframework');
const FULL = '_ns_sa_t_server_n_echo_v_0_0_1';

describe('server-action E2E through workerd (stage 3/4)', () => {
  let port = 0;
  let provider = null;
  let dir = '';
  let child = null;

  function post(route, body) {
    return fetch(`http://127.0.0.1:${port}/api/server-action/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    port = await freePort();
    provider = await startStaticProvider({ ...nodeBinding, root, port: await freePort() });
    const workerCode = await buildRenderWorker({ mode: 'development' });
    const config = writeWorkerdConfig({ workerCode, port, providerOrigin: `${provider.origin}/` });
    dir = config.dir;
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port });
  }, 120_000);

  afterAll(() => {
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    if (child) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    provider?.watcher.close();
    provider?.server.close();
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  // 1) happy path → action runs in the isolate, echoes input
  it('executes the action E2E via the Worker Loader isolate', async () => {
    const ok = await post(`${FULL}/echo`, { text: 'hello world' });
    expect(ok.status, 'action returns 200').toBe(200);
    expect(await ok.json(), 'action executed in isolate and echoed input').toEqual({ echoed: 'hello world' });
  });

  // 2) Zod validation failure → 400
  it('rejects bad input with 400 SERVER_ACTION_VALIDATION', async () => {
    const bad = await post(`${FULL}/echo`, { text: 123 });
    expect(bad.status, 'invalid input → 400').toBe(400);
    expect((await bad.json()).error.code, 'zod validation error surfaced').toBe('SERVER_ACTION_VALIDATION');
  });

  // 3) unknown action on a real module → 404 (DI resolve miss)
  it('answers 404 SERVER_ACTION_NOT_FOUND for an unknown action', async () => {
    const noAction = await post(`${FULL}/nope`, { text: 'x' });
    expect(noAction.status, 'unknown action → 404').toBe(404);
    expect((await noAction.json()).error.code, 'action-not-found surfaced').toBe('SERVER_ACTION_NOT_FOUND');
  });

  // 4) unknown module → 404 (private monolith not found; the THIN RUNNER answers "can't serve"
  // generically — it fetches whatever artifact the verdict names)
  it('answers 404 ARTIFACT_NOT_FOUND for an unknown module', async () => {
    const noMod = await post('_ns_sa_t_server_n_missing_v_0_0_1/echo', { text: 'x' });
    expect(noMod.status, 'unknown module → 404').toBe(404);
    expect((await noMod.json()).error.code, 'artifact-not-found surfaced').toBe('ARTIFACT_NOT_FOUND');
  });
});
