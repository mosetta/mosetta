import { afterEach, describe, expect, it } from 'vitest';
import code from '../../../apps/api/tiles/code/code.server';
import { sriOf } from '../../build/src/release.mjs';
import { writeTar } from '../../tar/src/tar.mjs';
import { PUBLISH_TARGET_HEADER } from '../../server-action/src/core/core';
import { codeIoFetch, codeProviderGeneration, rootCodeIoRuntime } from '../../host-platform/src/authorities';
import type { IRootCodeIoConfig, TCodeIoProps } from '../../host-platform/src/authorities';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/sql';
import type { IStoreConnector } from '../../stores/src/stores';
import { cleanupProjectIo, projectIoFixture } from './projectIoFixture';

afterEach(cleanupProjectIo);

async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface IProfileCounts {
  codeIoCalls: number;
  runtimeCalls: number;
  sqlReads: number;
  sqlWrites: number;
  sqlBatches: number;
  permissionCatalogFetches: number;
  s3Gets: number;
  s3Puts: number;
  verifyCalls: number;
}

function wrapSqlCounter(sql: ISqlDatabase, counts: IProfileCounts): ISqlDatabase {
  const rawStmts = new WeakMap<ISqlStatement, ISqlStatement>();
  const countQuery = (query: string): void => {
    const trimmed = query.trim().toUpperCase();
    if (trimmed.startsWith('INSERT') || trimmed.startsWith('UPDATE') || trimmed.startsWith('DELETE') || (trimmed.startsWith('WITH') && /\b(INSERT|UPDATE|DELETE)\b/.test(trimmed))) {
      counts.sqlWrites++;
    } else {
      counts.sqlReads++;
    }
  };
  const wrapStmt = (stmt: ISqlStatement, query: string): ISqlStatement => {
    const wrapped: ISqlStatement = {
      bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values), query),
      first: <T = Record<string, unknown>>() => {
        countQuery(query);
        return stmt.first<T>();
      },
      all: <T = Record<string, unknown>>() => {
        countQuery(query);
        return stmt.all<T>();
      },
      run: () => {
        countQuery(query);
        return stmt.run();
      },
    };
    rawStmts.set(wrapped, stmt);
    return wrapped;
  };
  return {
    prepare: (query: string) => wrapStmt(sql.prepare(query), query),
    batch: async (statements) => {
      counts.sqlBatches++;
      return sql.batch(statements.map((s) => rawStmts.get(s) ?? s));
    },
  };
}

async function buildCabinetLikeTar(tileCount = 12, depCount = 14): Promise<{ request: Request; totalFiles: number }> {
  const encoder = new TextEncoder();
  const publicFiles: Record<string, string> = {};
  const privateFiles: Record<string, string> = {};
  const publicCatalog: unknown[] = [];
  const privateCatalog: unknown[] = [];

  for (let i = 0; i < tileCount; i++) {
    const name = `tile${i}`;
    const compKey = `@mosetta/cabinet@0.0.48/${name}/${name}.component.js`;
    const compJsonKey = `@mosetta/cabinet@0.0.48/${name}/${name}.component.json`;
    const cssKey = `@mosetta/cabinet@0.0.48/${name}/${name}.styles.css`;
    const compCode = `/* component ${i} */ export default function C${i}() { return null; }`;
    const cssCode = `.t${i} { color: #fff; }`;
    publicFiles[compKey] = compCode;
    publicFiles[compJsonKey] = JSON.stringify({ settings: [] });
    publicFiles[cssKey] = cssCode;
    publicCatalog.push({
      id: `@mosetta/cabinet@0.0.48/${name}/component`,
      reference: { namespace: '@mosetta/cabinet', type: 'component', name, version: '0.0.48' },
      dependencies: [],
      assets: [`${name}.component.json`, `${name}.styles.css`],
      integrity: await sriOf(encoder.encode(compCode)),
    });
    if (i < 5) {
      const srvKey = `@mosetta/cabinet@0.0.48/${name}/${name}.server.mjs`;
      const mapKey = `@mosetta/cabinet@0.0.48/${name}/${name}.server.mjs.map`;
      const srvCode = `export default { fetch() { return new Response('${i}'); } };`;
      privateFiles[srvKey] = srvCode;
      privateFiles[mapKey] = '{"version":3,"mappings":""}';
      privateCatalog.push({
        id: `@mosetta/cabinet@0.0.48/${name}/server`,
        reference: { namespace: '@mosetta/cabinet', type: 'server', name, version: '0.0.48' },
        dependencies: [],
        assets: [],
        integrity: await sriOf(encoder.encode(srvCode)),
      });
    }
  }

  for (let d = 0; d < depCount; d++) {
    const pkg = `@mosetta/dep${d}`;
    const ver = '0.0.45';
    const jsKey = `deps/${pkg}@${ver}/dep${d}@${ver}.js`;
    const jsonKey = `deps/${pkg}@${ver}/dep${d}@${ver}.json`;
    const mapKey = `deps/${pkg}@${ver}/dep${d}@${ver}.js.map`;
    const jsCode = `/* dep ${d} */`;
    publicFiles[jsKey] = jsCode;
    publicFiles[jsonKey] = '{}';
    privateFiles[mapKey] = '{"version":3}';
    publicCatalog.push({
      id: `deps/${pkg}@${ver}`,
      reference: { type: 'package', specifier: pkg, version: ver },
      dependencies: [],
      assets: [],
      integrity: await sriOf(encoder.encode(jsCode)),
    });
  }

  const describeFiles = (files: Record<string, string>) => Promise.all(
    Object.entries(files).map(async ([key, text]) => ({
      key,
      sha256: await sha256Hex(text),
      size: encoder.encode(text).byteLength,
    })),
  );
  const tarEntries = (side: string, files: Record<string, string>) => Object.entries(files).map(([key, text]) => ({
    name: `${side}/${key}`,
    data: encoder.encode(text),
  }));

  const manifest = {
    catalogs: { public: publicCatalog, private: privateCatalog },
    files: { public: await describeFiles(publicFiles), private: await describeFiles(privateFiles) },
    provenance: { commit: 'deadbeef', dirty: false },
  };
  const totalFiles = Object.keys(publicFiles).length + Object.keys(privateFiles).length;
  const request = new Request('https://api.test/api/server-action/code/push', {
    method: 'POST',
    headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: 'palettes/@mosetta/cabinet', palette: '@mosetta/cabinet' }) },
    body: writeTar([
      { name: 'release.json', data: encoder.encode(JSON.stringify(manifest)) },
      ...tarEntries('public', publicFiles),
      ...tarEntries('private', privateFiles),
    ]),
  });
  return { request, totalFiles };
}

async function setupRuntimeHarness(options: { onBeforePut?: (putCount: number) => void; cloneProps?: boolean } = {}) {
  const f = await projectIoFixture(10_000, 'program', 'code.release');
  const counts: IProfileCounts = {
    codeIoCalls: 0,
    runtimeCalls: 0,
    sqlReads: 0,
    sqlWrites: 0,
    sqlBatches: 0,
    permissionCatalogFetches: 0,
    s3Gets: 0,
    s3Puts: 0,
    verifyCalls: 0,
  };
  const countedSql = wrapSqlCounter(f.sql, counts);
  const pair: [IStoreConnector, IStoreConnector] = [
    {
      name: 'palettes/@mosetta/cabinet:public-code',
      store: 'public-code',
      intent: 'read-write',
      connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: 'public/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } },
    },
    {
      name: 'palettes/@mosetta/cabinet:private-code',
      store: 'private-code',
      intent: 'read-write',
      connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: 'private/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } },
    },
  ];
  const providerGeneration = await codeProviderGeneration(pair);
  const operation = {
    ...f.operation,
    target: { ...f.operation.target, name: 'palettes/@mosetta/cabinet', providerGeneration },
  };
  await f.engine.open(operation);

  const objects = new Map<string, string>();
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    if (req.method === 'GET') {
      counts.s3Gets++;
      const headers = new Headers();
      if (path.endsWith('/releases/bindings/contract/v1.json')) headers.set('x-mosetta-release-contract', 'atomic-v1');
      if (!objects.has(path)) return new Response(null, { status: 404, headers });
      headers.set('etag', '"fixture"');
      return new Response(objects.get(path), { headers });
    }
    if (req.method === 'PUT') {
      counts.s3Puts++;
      options.onBeforePut?.(counts.s3Puts);
      if (req.headers.get('if-none-match') === '*' && objects.has(path)) return new Response(null, { status: 412 });
      if (req.headers.has('if-match') && (!objects.has(path) || req.headers.get('if-match') !== '"fixture"')) return new Response(null, { status: 412 });
      objects.set(path, await req.text());
      return new Response(null, { status: 200, headers: { etag: '"fixture"' } });
    }
    throw new Error(`Unexpected method ${req.method}`);
  };

  const permFetch: typeof fetch = () => {
    counts.permissionCatalogFetches++;
    return Promise.resolve(Response.json({ version: 1, palettes: {} }));
  };
  const verifier = {
    verify: (token: string) => {
      counts.verifyCalls++;
      return f.verifier.verify(token);
    },
  } as typeof f.verifier;

  const makeConfig = (): IRootCodeIoConfig => ({
    database: countedSql,
    ttlMs: 10_000,
    verifier,
    providers: () => f.providers,
    permissions: new ProjectPermissionCatalogues(permFetch, Date.now, 10_000),
    cabinetProjectId: f.projectId,
    operatorPermission: '@mosetta/cabinet.operate',
    storeFetch: send,
    sources: { bind: () => Promise.resolve(null), check: () => Promise.resolve({} as never) },
    target: () => ({ public: pair[0], private: pair[1] }),
  });

  const props: TCodeIoProps = {
    mode: 'root-route',
    credential: f.tokens.accessToken,
    expiresAtMs: f.initial.proof.expiresAt * 1000,
    operation,
    codeOperation: 'release.push',
  };

  const port = {
    fetch: (request: Request) => {
      counts.codeIoCalls++;
      return codeIoFetch(request, () => {
        counts.runtimeCalls++;
        const callProps = options.cloneProps ? (JSON.parse(JSON.stringify(props)) as TCodeIoProps) : props;
        return rootCodeIoRuntime(makeConfig(), callProps);
      }, send);
    },
  };
  return { f, counts, objects, port };
}

describe('CodeIo release push invocation reuse and live revocation safety', () => {
  it('avoids repeated permission catalog fetches, SQL materializations, and JWT verifies across an 88-file push', async () => {
    const { request } = await buildCabinetLikeTar(12, 14);
    const { counts, port } = await setupRuntimeHarness();
    const res = await code.fetch(request, { CODE_IO: port });
    expect(res.status).toBe(200);
    // Previously: 726 catalog fetches, 732 SQL writes, 1610 JWT verifies, 555 S3 GETs.
    expect(counts.permissionCatalogFetches).toBeLessThanOrEqual(2);
    expect(counts.sqlWrites).toBeLessThanOrEqual(15);
    expect(counts.verifyCalls).toBe(1);
    expect(counts.s3Gets).toBeLessThan(420);
  });

  it('reuses invocation caches across JSON-cloned CodeIo RPC props (VPS exportsBridge / CF Worker RPC)', async () => {
    const { request } = await buildCabinetLikeTar(12, 14);
    const { counts, port } = await setupRuntimeHarness({ cloneProps: true });
    const res = await code.fetch(request, { CODE_IO: port });
    expect(res.status).toBe(200);
    expect(counts.permissionCatalogFetches).toBeLessThanOrEqual(2);
    expect(counts.sqlWrites).toBeLessThanOrEqual(15);
    expect(counts.verifyCalls).toBe(1);
    expect(counts.s3Gets).toBeLessThan(420);
  });

  it('rejects immediately when the caller grant is revoked mid-push despite invocation cache reuse', async () => {
    let revoked = false;
    const harness = await setupRuntimeHarness({
      onBeforePut: (putCount) => {
        if (!revoked && putCount >= 5) {
          revoked = true;
          harness.f.db.prepare('UPDATE identity_grants SET revoked_at = 1 WHERE session_id = ?').run(harness.f.tokens.sessionId);
        }
      },
    });
    const { request } = await buildCabinetLikeTar(4, 3);
    const res = await code.fetch(request, { CODE_IO: harness.port });
    expect(res.status).toBe(401);
    expect(harness.objects.has('/code/public/index.json')).toBe(false);
    expect(harness.objects.has('/code/private/index.json')).toBe(false);
  });

  it('rejects immediately when project access_revision advances mid-push despite materialized snapshot reuse', async () => {
    let bumped = false;
    const harness = await setupRuntimeHarness({
      onBeforePut: (putCount) => {
        if (!bumped && putCount >= 5) {
          bumped = true;
          harness.f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(harness.f.projectId);
        }
      },
    });
    const { request } = await buildCabinetLikeTar(4, 3);
    const res = await code.fetch(request, { CODE_IO: harness.port });
    expect(res.status).toBe(403);
    expect(harness.objects.has('/code/public/index.json')).toBe(false);
    expect(harness.objects.has('/code/private/index.json')).toBe(false);
  });

  it('never shares in-flight Promises or request-bound I/O stubs across concurrent rootCodeIoRuntime invocations and clears permission snapshots on fresh=true', async () => {
    const f = await projectIoFixture(10_000, 'program', 'code.release');
    const pair: [IStoreConnector, IStoreConnector] = [
      {
        name: 'palettes/@mosetta/iso:public-code',
        store: 'public-code',
        intent: 'read-write',
        connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: 'public/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } },
      },
      {
        name: 'palettes/@mosetta/iso:private-code',
        store: 'private-code',
        intent: 'read-write',
        connector: { transport: 's3', endpoint: 'https://s3.test/', bucket: 'code', prefix: 'private/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'synthetic' } },
      },
    ];
    const providerGeneration = await codeProviderGeneration(pair);
    const operation = {
      ...f.operation,
      target: { ...f.operation.target, name: 'palettes/@mosetta/iso', providerGeneration },
    };
    await f.engine.open(operation);
    const propsA: TCodeIoProps = {
      mode: 'root-route',
      credential: f.tokens.accessToken,
      expiresAtMs: f.initial.proof.expiresAt * 1000,
      operation,
      codeOperation: 'release.push',
    };
    const propsB = JSON.parse(JSON.stringify(propsA)) as TCodeIoProps;

    let releaseVerifyA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseVerifyA = resolve;
    });
    const calls = { verifierA: 0, verifierB: 0, permA: 0, permB: 0 };
    const makeCfg = (which: 'A' | 'B'): IRootCodeIoConfig => ({
      database: f.sql,
      ttlMs: 10_000,
      verifier: {
        verify: async (token: string) => {
          if (which === 'A') {
            calls.verifierA++;
            await gateA;
          } else {
            calls.verifierB++;
          }
          return f.verifier.verify(token);
        },
      } as typeof f.verifier,
      providers: () => f.providers,
      permissions: new ProjectPermissionCatalogues(() => {
        if (which === 'A') calls.permA++;
        else calls.permB++;
        return Promise.resolve(Response.json({ version: 1, palettes: {} }));
      }, Date.now, 10_000),
      cabinetProjectId: f.projectId,
      operatorPermission: '@mosetta/cabinet.operate',
      sources: { bind: () => Promise.resolve(null), check: () => Promise.resolve({} as never) },
      target: () => ({ public: pair[0], private: pair[1] }),
    });

    // Request A starts and pauses inside verifierA; concurrent Request B MUST run its own verifierB without awaiting Request A's Promise.
    const reqA = rootCodeIoRuntime(makeCfg('A'), propsA);
    const reqB = await rootCodeIoRuntime(makeCfg('B'), propsB);
    expect(reqB.operation).toBe('release.push');
    expect(calls.verifierA).toBe(1);
    expect(calls.verifierB).toBe(1);
    releaseVerifyA();
    await reqA;

    // Trigger permission snapshot via executor.confirm(), then verify fresh=true clears cached permissionSnapshots.
    await reqB.physical.executor.confirm(operation);
    const permBeforeFresh = calls.permB;
    const reqFresh = await rootCodeIoRuntime(makeCfg('B'), JSON.parse(JSON.stringify(propsA)) as TCodeIoProps, { fresh: true });
    await reqFresh.physical.executor.confirm(operation);
    expect(calls.permB).toBeGreaterThan(permBeforeFresh);
  });
});
