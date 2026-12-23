export default {
  id: 'catalog.ssr',
  title: 'Render catalog data in the public HTML',
  async execute({ origin, path, client, marker }, i) {
    const { status, text, serverTiming, durationMs } = await client.request(origin + path + '?i=' + i, {
      useJar: false, headers: { accept: 'text/html' }, timeoutMs: 10_000,
    });
    const ok = status === 200 && text.includes('<h1>Catalog-' + marker + '</h1>')
      && text.includes('data-request="' + i + '"');
    const limited = !ok && text.includes('data-catalog-error="quota"');
    return { status, ok, limited, serverTiming, httpMs: [durationMs], workerBusy: status === 503 && text.includes('Worker capacity unavailable') };
  },
};
