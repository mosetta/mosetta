// Native workerd proof: cached action code must receive a fresh SDK callback reference on each event.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd } from './harness/workerd.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FULL = '_ns_caps_t_server_n_requestCaps_v_0_0_1';

describe('request-bound SITE_TOKEN in a cached native action isolate', () => {
  let child;
  let dir;
  let origin;

  beforeAll(async () => {
    const action = await esbuild.build({ entryPoints: [path.join(here, 'fixtures/requestCaps/requestCaps.server.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent' });
    const source = `
      import { WorkerEntrypoint } from 'cloudflare:workers';
      import { LineRunner } from '../../server/src/factory/lineRunner.ts';
      import { SiteKnowledge } from '../../server/src/factory/siteKnowledge.ts';
      import { StoreResolver } from '../../server/src/factory/shared.ts';
      import { StoreConnectors } from '../../stores/src/stores.ts';
      import { storesFromSingleOrigin, ISOLATE_ENTRY_MODULE } from '@mosetta/router/core';
      import { HostContextCodec, IDENTITY_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
      let runner;
      let compositions = 0;
      let callbacks = 0;
      export class Callback extends WorkerEntrypoint {
        fetch(request) {
          callbacks += 1;
          if (new URL(request.url).origin !== 'https://site.test') return new Response(null, {status:403});
          return Response.json({marker:this.ctx.props.marker, authorization:request.headers.get('authorization'), cookie:request.headers.get('cookie')});
        }
      }
      export default {
        async fetch(request, env, ctx) {
          if (new URL(request.url).pathname === '/__mosetta_ping__') return new Response(null,{status:204});
          runner ??= new LineRunner({get(name,factory){return env.LOADER.get(name,async()=>{compositions+=1;return factory();});}},
            'request-caps', fetch.bind(globalThis), null, new SiteKnowledge(0));
          const query = new URL(request.url).searchParams;
          const headers = new Headers({'content-type':'application/json',
            [IDENTITY_HEADER]:JSON.stringify({id:'alice',kind:'program',may:[]}),
            [SITE_HEADER]:HostContextCodec.encodeSite({origin:'https://site.test',code:{api:'https://api.test',palette:'caps'}})});
          const asked = new Request('https://site.test/api/server-action/${FULL}/echo', {method:'POST',headers,
            body:JSON.stringify({path:query.get('path')??'/current'})});
          const instruction = {cacheId:'sa:${FULL}',modules:{},sources:{[ISOLATE_ENTRY_MODULE]:${JSON.stringify(action.outputFiles[0].text)}},
            data:{CALLER_OUTBOUND:'untrusted static module data'}};
          const resolver = new StoreResolver(new StoreConnectors([]),storesFromSingleOrigin('https://unused.test/'),fetch.bind(globalThis));
          const grants = {store(){throw new Error('no store requested');},secrets:null,database:null,actions:[],actionsKey:null,outbound:null,
            callerOutbound:ctx.exports.Callback({props:{marker:query.get('marker')}})};
          const result = await runner.runLine(instruction,asked,resolver,'fixed','epoch',[],grants);
          const reply = new Response(result.body,result);
          reply.headers.set('x-compositions',String(compositions));
          reply.headers.set('x-callbacks',String(callbacks));
          return reply;
        }
      };`;
    const worker = await esbuild.build({ stdin: { contents: source, resolveDir: here, sourcefile: 'request-caps-native.ts' },
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false,
      external: ['cloudflare:*'], conditions: ['workerd', 'worker', 'import', 'default'], logLevel: 'silent' });
    const port = await freePort();
    const config = writeWorkerdConfig({ workerCode: worker.outputFiles[0].text, port, providerOrigin: 'https://unused.test/', compatibilityDate: '2026-07-01' });
    dir = config.dir;
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port });
    origin = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(() => {
    child?.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reuses module globals but resolves the current request callback for both events', async () => {
    const first = await fetch(`${origin}/?marker=first`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ calls: 1, reply: { marker: 'first', authorization: null, cookie: null }, blocked: null, transferable: false });
    const second = await fetch(`${origin}/?marker=second`);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ calls: 2, reply: { marker: 'second', authorization: null, cookie: null }, blocked: null, transferable: false });
    expect(second.headers.get('x-compositions')).toBe('1');
    expect(second.headers.get('x-callbacks')).toBe('2');
  });

  it('rejects another destination before using its host capability', async () => {
    const response = await fetch(`${origin}/?marker=outside&path=${encodeURIComponent('https://outside.test/')}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reply: null, blocked: expect.stringContaining('declared origin'), transferable: false });
    expect(response.headers.get('x-compositions')).toBe('1');
    expect(response.headers.get('x-callbacks')).toBe('2');
  });
});
