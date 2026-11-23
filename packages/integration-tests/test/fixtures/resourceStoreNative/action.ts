import { parseStoreConnectors, StoreConnectors } from '../../../../stores/src/stores';
export default {
  async fetch(request: Request, env: Record<string, unknown>) {
    const input = await request.json() as { op: string; store: 'content' | 'private-code'; key: string; count?: number };
    const handle = new StoreConnectors(parseStoreConnectors(env.PROVIDERS, env)).pick(input.store, 'get');
    if (!handle) return new Response(null, { status: 404 });
    try {
      if (input.op === 'parallel') return Response.json({ replies: await Promise.all(Array.from({ length: input.count ?? 17 }, async () => {
        const response = await handle.get(input.key);
        return { status: response.status, body: await response.text() };
      })) });
      if (input.op === 'list') return Response.json(await handle.list(input.key));
      if (input.op === 'put') return await handle.put(input.key, 'forbidden');
      if (input.op === 'delete') return await handle.delete(input.key);
      const response = await handle.get(input.key); const headers = new Headers(response.headers); headers.set('cache-control', 'public, max-age=600');
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return new Response(null, { status: 403 });
    }
  },
};
