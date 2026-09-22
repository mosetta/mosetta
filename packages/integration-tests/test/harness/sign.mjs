import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

// SigV4 signing for tests that hit the CLOSED dev surfaces directly. The implementation is the
// same one the client and the verifier use (`@distrojs/provider/src/sigv4.ts`): node does not
// import TS — bundle on the fly, like the rest of the tests.
const here = path.dirname(fileURLToPath(import.meta.url));
let lib = null;

async function sigv4() {
  if (!lib) {
    const out = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', '..', 'provider', 'src', 'sigv4.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
    });
    lib = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  }
  return lib;
}

/** fetch signed with the given key pair (`dev.keys.read` / `dev.keys.write`) */
export async function signedFetch(url, init = {}, credentials) {
  const { signRequest } = await sigv4();
  const headers = await signRequest({
    method: init.method ?? 'GET',
    url,
    credentials,
    body: typeof init.body === 'string' ? init.body : init.body instanceof Uint8Array ? init.body : undefined,
  });
  return fetch(url, { ...init, headers: { ...(init.headers ?? {}), ...headers } });
}
