import { parseStoreConnectors, StoreConnectors } from '../../../../stores/src/stores';
export default {
  async fetch(request: Request, env: Record<string, unknown>) {
    const input = await request.json() as { op: string; store: 'content' | 'private-code'; key: string };
    const handle = new StoreConnectors(parseStoreConnectors(env.PROVIDERS, env)).pick(input.store, 'get');
    if (!handle) return new Response(null, { status: 404 });
    try {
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
