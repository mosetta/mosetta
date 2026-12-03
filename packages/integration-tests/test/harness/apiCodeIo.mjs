import { STORE_INDEX_KEY } from '../helpers/threeTierFixture.mjs';

/** Only discovery is exercised here; token/device interactions belong to their own OAuth suite. */
export async function apiCodeIoDiscovery(lib, authority, request) {
  const url = new URL(request.url), issuer = authority.env.IDENTITY_ISSUER;
  if (url.origin === issuer && url.pathname === '/.well-known/oauth-authorization-server') {
    const unavailable = () => { throw new Error('OAuth token interaction is outside this release fixture'); };
    return new lib.IdentityOAuthHttp(issuer, { read: unavailable, register: unavailable }, { exchange: unavailable, refresh: unavailable }, undefined,
      { start: unavailable, poll: unavailable }).handle(request);
  }
  return ['https://mosetta.test', 'https://api.mosetta.test'].includes(url.origin) ? lib.apiIdentityDiscovery(request, issuer) : null;
}

// Node release-semantics adapter, not a SQL/native/Source admission proof. Raw cores stay private.
export function apiCodeIoHarness(lib, { original, identity, authority, send, runAction }) {
  let captured = null;
  const token = /^Bearer ([^\s,]+)$/.exec(original.headers.get('authorization') ?? '')?.[1] ?? null;
  const requireCurrent = (current, projectId, permissions) => {
    const policy = new lib.AccessPolicy(projectId, current.scopeIds);
    if (!permissions.every((permission) => policy.can(current, permission, '*'))) throw new lib.IdentityError('FORBIDDEN');
  };
  const checkpoint = () => {
    if (!captured || Date.now() >= captured.deadlineMs) throw new lib.IdentityError('IDENTITY_UNAVAILABLE');
  };
  const check = async () => {
    checkpoint();
    const project = captured.palette ? await lib.apiPaletteProject(authority.registry, captured.palette) : await authority.registry.byId(captured.projectId);
    if (!project || project.id !== captured.projectId || project.status !== 'active' || project.ready !== true) throw new lib.IdentityError('FORBIDDEN');
    const current = lib.IdentityReplies.value(await authority.env.IDENTITY_AUTHORITY.current(token, captured.projectId, true));
    if (current.projectId !== captured.projectId || current.tokenId !== captured.proof.tokenId || current.sessionId !== captured.proof.sessionId
      || current.personId !== captured.proof.personId || current.cacheable && current.expiresAtMs <= Date.now()) throw new lib.IdentityError('IDENTITY_UNAVAILABLE');
    requireCurrent(current, captured.projectId, captured.permissions);
    checkpoint();
  };
  return {
    async captureTarget(target, permission) {
      if (!token || captured) throw new lib.IdentityError('FORBIDDEN');
      const project = target.palette ? await lib.apiPaletteProject(authority.registry, target.palette) : await authority.registry.byId(authority.cabinet.id);
      if (!project || project.status !== 'active' || project.ready !== true) throw new lib.IdentityError('FORBIDDEN');
      const resolved = await identity.caller(project.id);
      const permissions = target.palette ? [permission] : ['@mosetta/cabinet.operate', permission];
      requireCurrent(resolved.current, project.id, permissions);
      captured = { name: target.name, palette: target.palette ?? null, projectId: project.id, permission, permissions, proof: resolved.proof,
        deadlineMs: Math.min(resolved.proof.expiresAt * 1000, resolved.current.cacheable ? resolved.current.expiresAtMs : Infinity) };
      await check();
    },
    async run(request, selected) {
      if (!selected || !captured || captured.name !== selected.target.name) throw new lib.IdentityError('FORBIDDEN');
      const operation = { plan: 'release.plan', push: 'release.push', draft: 'draft.add', drafts: 'draft.list' }[selected.action];
      if (!operation || lib.codeIoPermission(operation) !== captured.permission) throw new lib.IdentityError('FORBIDDEN');
      await check();
      const cores = Object.fromEntries(['public', 'private'].map((side) => {
        const providers = selected.target.providers.filter((provider) => provider.store === side + '-code');
        if (providers.length !== 1) throw new lib.IdentityError('INVALID_CONFIG');
        return [side, new lib.StoreCapabilityCore({ provider: providers[0], mode: operation === 'release.plan' || operation === 'draft.list' ? 'read' : 'read-write' }, async (input, init) => {
          // ConnectorHandle has completed body preparation and SigV4 before entering this hook.
          await check(); checkpoint(); return send(input, init);
        })];
      }));
      let closed = false, cataloguePhase = false;
      const port = { async fetch(call) {
        try {
          const url = new URL(call.url), action = url.pathname.slice(1), side = url.searchParams.get('side'), key = url.searchParams.get('key');
          if (closed || url.origin !== lib.CODE_IO_ORIGIN || url.username || url.password || url.hash || key === null || !['public', 'private'].includes(side)
            || [...url.searchParams.keys()].some((name) => !['side', 'key'].includes(name) || url.searchParams.getAll(name).length !== 1)
            || call.headers.has('authorization') || call.headers.has('cookie')) throw new lib.IdentityError('FORBIDDEN');
          if (!['get', 'conditional', 'list', 'put', 'delete', 'trace', 'finish', 'abandon'].includes(action)
            || call.method !== (['put', 'trace', 'finish', 'abandon'].includes(action) ? 'POST' : action === 'delete' ? 'DELETE' : 'GET')) throw new lib.IdentityError('INVALID_REQUEST');
          const rawMeta = call.headers.get(lib.CODE_IO_META), meta = rawMeta === null ? {} : JSON.parse(rawMeta);
          if (!meta || typeof meta !== 'object' || Array.isArray(meta) || rawMeta?.length > 4096
            || Object.entries(meta).some(([name, value]) => !['contentType', 'cacheControl', 'ifMatch', 'ifNoneMatch'].includes(name) || typeof value !== 'string' || value.length > 2048 || /[\r\n]/.test(value))
            || meta.ifNoneMatch !== undefined && meta.ifNoneMatch !== '*') throw new lib.IdentityError('INVALID_REQUEST');
          const bytes = ['put', 'trace'].includes(action) ? new Uint8Array(await call.arrayBuffer()) : null;
          await check();
          if (action === 'finish' || action === 'abandon') {
            if (side !== 'private' || key !== '' || action === 'abandon' && cataloguePhase) throw new lib.IdentityError('IDENTITY_UNAVAILABLE');
            closed = true; return new Response(null, { status: 204 });
          }
          if (action === 'trace' && (side !== 'private' || operation !== 'release.push')) throw new lib.IdentityError('FORBIDDEN');
          const method = { get: 'GET', conditional: 'GET', list: 'LIST', put: 'PUT', delete: 'DELETE', trace: 'PUT' }[action];
          const putMeta = action === 'trace' ? { contentType: 'application/json; charset=utf-8', ifNoneMatch: '*' } : meta;
          const allowed = lib.codeIoKeyAllowed(action === 'trace' ? 'release.trace' : operation, method, key, {
            ...(captured.palette ? { palette: captured.palette } : {}),
            ...(putMeta.ifNoneMatch ? { ifNoneMatch: putMeta.ifNoneMatch } : {}),
          });
          if (!allowed) throw new lib.IdentityError('FORBIDDEN');
          if (action === 'put' && operation === 'release.push' && key === STORE_INDEX_KEY) cataloguePhase = true;
          const store = cores[side];
          return await (action === 'get' ? store.get(key) : action === 'conditional' ? store.conditionalGet(key, meta.ifMatch ?? null)
            : action === 'list' ? Response.json(await store.list(key)) : action === 'delete' ? store.delete(key)
              : store.put(key, bytes, putMeta));
        } catch (error) {
          const safe = error instanceof lib.IdentityError ? error : new lib.IdentityError('IDENTITY_UNAVAILABLE');
          return Response.json({ error: { code: safe.code } }, { status: safe.status, headers: { [lib.CODE_IO_ERROR]: '1' } });
        }
      } };
      return runAction(request, { [lib.CODE_IO_BINDING]: port });
    },
  };
}
