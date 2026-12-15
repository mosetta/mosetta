import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { createMemoryDevRuntime } from '../src/dev-runtime';

const palette = '@mosetta/editor';
const version = '1.0.0';
const bootstrap = 'e'.repeat(96);
const path = '/__mosetta__/distributions/recovery';

function brokenEditor() {
  const index = JSON.stringify({ version: 1, palettes: { [palette]: { latest: version, versions: [version], internal: true } } });
  const base = { version: 1, pkg: palette, release: version };
  const id = palette + '@' + version;
  const actions = [{ name: 'save', capabilities: ['admin.api', 'content.read'], input: { type: 'object' } }];
  // No JS is available, so neither the broken UI nor a server action can help.
  return {
    'public/index.json': index, 'private/index.json': index,
    [`private/${id}/manifest.json`]: JSON.stringify({ ...base, entities: [{ id: id + '/content/server', offers: { actions } }] }),
    [`public/${id}/manifest.json`]: JSON.stringify({ ...base, entities: [{ id: id + '/page/component' }] }),
    [`public/${id}/site-pages.json`]: JSON.stringify({ format: 1, palette, version, entries: [{
      kind: 'pages', name: 'workbench', document: { id: 'shell', reference: id + '/page', pattern: '/workbench/{...rest}', children: [] },
    }] }),
  };
}

it('restores a disconnected editor and its missing managed route without executing a tile', async () => {
  const runtime = await createMemoryDevRuntime({
    files: brokenEditor(), contentProfile: { bootstrap, expiresAtMs: Date.now() + 60_000, root: 'b'.repeat(64) },
  });
  try {
    expect((await runtime.fetch(path)).status).toBe(403);
    const login = await runtime.fetch('/__mosetta__/dev/session?key=' + bootstrap);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const headers = { origin: runtime.origin, cookie, 'content-type': 'application/json' };
    const fetch = (url: string, init?: RequestInit) => runtime.fetch(url, { ...init, headers });
    const distributions = '/__mosetta__/distributions';
    const disable = await fetch(distributions, { method: 'PUT', body: JSON.stringify({ disabled: [palette] }) });
    expect(await disable.json()).toMatchObject({ disabled: [palette] });
    const page = await fetch(path);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toContain('no-store');
    const script = (await page.text()).match(/<script [^>]+>([\s\S]+?)<\/script>/)?.[1];
    const output = { textContent: '' };
    const form = {
      elements: { version: { value: '' } }, querySelector: () => ({}),
      onsubmit: undefined as unknown as (event: { preventDefault(): void }) => Promise<void>,
    };
    runInNewContext(script!, { fetch, URLSearchParams, document: { querySelector: (tag: string) => tag === 'form' ? form : output } });
    await form.onsubmit({ preventDefault() {} });
    expect(output.textContent).toContain('Editor 1.0.0 enabled');
    expect(await (await fetch(distributions)).json()).toMatchObject({ disabled: [] });
    expect(runtime.content.has('pages/workbench/versions/1.json')).toBe(true);
    await form.onsubmit({ preventDefault() {} });
    expect(output.textContent).toContain('Editor 1.0.0 enabled');
    expect(runtime.content.has('pages/workbench/versions/2.json')).toBe(false);
  } finally {
    await runtime.close();
  }
});
