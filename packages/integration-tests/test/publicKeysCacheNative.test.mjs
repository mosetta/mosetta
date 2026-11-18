import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { exportJWK, generateKeyPair } from 'jose';
import { describe, it } from 'vitest';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy } from '../../identity/src/identity.ts';
import { freePort } from './harness/freePort.mjs';
import { nativeFixtureFetch } from './harness/nativeFixtureFetch.mjs';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd, killWorkerd } from '../../cli/src/workerd.mjs';

describe('native concurrent cold public key cache', () => {
  it('verifies two independent entrypoint events from one public-data load without borrowing a request promise', async () => {
    const code = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const pair = await generateKeyPair('ES256', { extractable: true });
    const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK(pair.privateKey), kid: 'native-cold' }] }, 'native-cold');
    const policy = new AccessPassPolicy({ issuer: 'https://identity.invalid', audience: 'mosetta:native-cold' });
    const token = await new AccessPassIssuer(policy, keys).issue({ personId: 'native-person', sessionId: 'native-session',
      kind: 'program', grantId: 'native-grant', sessionExpiresAt: Math.floor(Date.now() / 1000) + 600 });
    const worker = [
      "import {WorkerEntrypoint} from 'cloudflare:workers';",
      'import {PublicAccessKeysCache,AccessPassPolicy,AccessPassVerifier} from ' + JSON.stringify(code + '/packages/identity/src/identity.ts') + ';',
      'const cache=new PublicAccessKeysCache(Date.now,10000,1000);',
      'let reads=0,active=0,maxActive=0;',
      'export class KeyAuthority extends WorkerEntrypoint {async publicKeys(){reads++;active++;maxActive=Math.max(maxActive,active);',
      'try{await new Promise(resolve=>setTimeout(resolve,100));return ' + JSON.stringify(keys.jwks()) + ';}finally{active--;}}}',
      'export class ProtectedRead extends WorkerEntrypoint {async fetch(){',
      'try{const verifier=new AccessPassVerifier(new AccessPassPolicy(' + JSON.stringify({ issuer: policy.issuer, audience: policy.audience }) + '),',
      'cache.using(()=>this.ctx.exports.KeyAuthority.publicKeys()));',
      'await verifier.verify(' + JSON.stringify(token) + ');return Response.json({verified:true});',
      '}catch(error){return Response.json({code:error.code??"UNKNOWN"},{status:error.status??500});}}}',
      'export default {async fetch(request,env,ctx){if(new URL(request.url).pathname==="/__mosetta_ping__")return new Response(null,{status:204});',
      'const entry=ctx.exports.ProtectedRead({props:{}});const replies=await Promise.all(Array.from({length:2},async()=>{',
      'const response=await entry.fetch(new Request("https://native-cold.invalid/read"));return {status:response.status,body:await response.json()};}));',
      'return Response.json({replies,reads,maxActive});}};',
    ].join('\n');
    const built = await esbuild.build({ stdin: { contents: worker, resolveDir: code, sourcefile: 'native-cold-keys.js' },
      bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', external: ['cloudflare:*'],
      conditions: ['workerd', 'worker', 'import', 'default'], logLevel: 'silent' });
    const port = await freePort();
    const config = writeWorkerdConfig({ workerCode: built.outputFiles[0].text, port, providerOrigin: 'https://unused.invalid/', compatibilityDate: '2026-07-01' });
    const logs = [];
    let child;
    try {
      child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port, log: line => logs.push(line) });
      const response = await nativeFixtureFetch('http://127.0.0.1:' + port + '/probe');
      const result = await response.json();
      assert.equal(response.status, 200);
      assert.deepEqual(result.replies, Array(2).fill({ status: 200, body: { verified: true } }));
      assert.equal(result.reads, 1); assert.equal(result.maxActive, 1);
      assert(!logs.some(line => /Promise will never complete|different request/i.test(line)));
    } catch (error) {
      throw new Error(String(error?.stack ?? error) + '\n' + logs.join('\n'));
    } finally {
      if (child) await killWorkerd(child);
      fs.rmSync(config.dir, { recursive: true, force: true });
    }
  }, 15_000);
});
