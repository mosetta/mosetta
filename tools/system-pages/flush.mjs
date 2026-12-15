import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

function systemPublisher(params, api) {
  const url = new URL(api);
  if (url.href !== url.origin + '/' || !['api.mosetta.dev', 'api.mosetta.link', 'api.mosetta.org'].includes(url.hostname)
    || url.protocol !== 'https:' || url.port) throw new Error('Use an exact https://api.mosetta.{dev,link,org} origin');
  const token = process.env.MOSETTA_OPERATOR_TOKEN?.trim();
  if (!token) throw new Error('MOSETTA_OPERATOR_TOKEN is required');
  return async (input) => {
    const res = await fetch(new URL('/v1/operator/system-pages', url), {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error', body: JSON.stringify({ ...params, ...input }), signal: AbortSignal.timeout(120_000),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || result?.ok !== true) {
      const { code = 'UNKNOWN', message } = result?.error ?? {};
      const detail = typeof message === 'string' ? `: ${JSON.stringify(message.slice(0, 400))}` : '';
      throw new Error(`System pages ${input.action ?? params.action} failed (${res.status} ${code})${detail}`);
    }
    return result;
  };
}

/** A retry starts at the beginning. Synced releases of this version are excluded in SQL. */
export async function refreshWorkbench(api, version, digest) {
  const run = systemPublisher({ site: 'editor', version, digest, action: 'apply' }, api);
  let cursor = '';
  let pages = 0;
  while (true) {
    const { next, updated } = await run({ cursor });
    if (next === null) break;
    if (typeof next !== 'string' || next <= cursor) throw new Error('Invalid Workbench migration cursor');
    pages += updated;
    cursor = next;
  }
  console.log(`Upgraded ${pages} managed Workbench pages to ${version}.`);
}

export async function flush(params, { api, plan, bundlePath }) {
  const run = systemPublisher(params, api);
  const preview = await run({ action: 'plan' });
  if (bundlePath) {
    const bytes = await readFile(bundlePath).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (bytes && preview.digest !== digestOf(bytes)) throw new Error('The released pages differ from the packed palette');
  }
  if (plan) return console.log(JSON.stringify(preview));
  console.log(JSON.stringify(await run({ action: 'apply', digest: preview.digest })));
}
