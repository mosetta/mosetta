import { SqlProjectCataloguePublish } from '../../tenancy/src/projectIo/sqlCataloguePublish';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS, SqlProjectResourceCatalogues, SqlRegistry, SqlServiceTechnical, SERVICE_TECHNICAL_PENDING_GUARD } from '../../tenancy/src/tenancy';
import type { IServiceTechnicalAttempt } from '../../tenancy/src/tenancy';
import { RootServiceTechnical, SERVICE_TECHNICAL_INTERNAL_MIGRATIONS } from '../../services/src/services';
import { SERVICE_IO_INTERNAL_MIGRATIONS, GuardedServiceInstallations } from '../../services/src/services';
import { ServiceHandshakeController, ServiceManagementController, INSTALLATIONS_PATH, SERVICES_PATH } from '../../services/src/protocolEntry';
import type { IServicesHost, IServiceConnection } from '../../services/src/protocolEntry';
import { signToken } from '../../host-platform/src/tokens/tokens';
import { d1Like } from '../tenancy/sqlite';
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
  cleanupProjectIo();
});
async function fixture(held = false) {
  let clock = Date.now();
  const primary = new DatabaseSync(':memory:'), internal = new DatabaseSync(':memory:'); databases.push(primary, internal);
  primary.exec('PRAGMA foreign_keys=ON'); for (const migration of REGISTRY_MIGRATIONS)primary.exec(migration.sql);
  for (const migration of [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS])internal.exec(migration.sql);
  for (const db of [primary, internal])db.function('strftime', { varargs: true }, (format)=>format === '%s' ? String(Math.floor(clock / 1000)) : format === '%f' ? new Date(clock).getUTCSeconds().toString().padStart(2, '0') + '.' + (clock % 1000).toString().padStart(3, '0') : null);
  const sql = d1Like(primary), inside = d1Like(internal), registry = new SqlRegistry(sql), catalogues = new SqlProjectResourceCatalogues(sql);
  const person = await registry.signIn({ issuer: 'https://idp.test', subject: 'technical-fixture', login: 'Shown' }); await registry.setProjectLimit(person, 2);
  const projects = new Map<string, { id: string; sourceKey: string; generation: number }>();
  for (const name of ['consumer', 'publisher']) {
    let projectId: string;
    if (held && name === 'consumer') {
      // A serving hold is inserted by creation, never by resetting an already-ready project.
      projectId = crypto.randomUUID();
      primary.prepare('INSERT INTO projects(id,subdomain,namespace,status,mode,storage_prefix,created_at,ready) VALUES(?,?,?,\'active\',\'shared\',?,\'fixture\',0)').run(projectId, name, name, 'projects/' + projectId + '/');
    } else {
      const made = await registry.create({ subdomain: name, owner: person }); if (!made.ok) throw new Error('Fixture create failed');
      projectId = made.project.id; await registry.setStatus(projectId, 'active');
    }
    await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, (name === 'consumer' ? 'c' : 'd').repeat(64));
    const source = await catalogues.source(projectId);
    projects.set('https://' + name + '.test', { id: projectId, sourceKey: source.sourceKey!, generation: source.sourceGeneration });
  }
  const consumerOrigin = 'https://consumer.test', publisherOrigin = 'https://publisher.test', secret = 'fixture-private-technical-only';
  const config = (origin: string)=>({ primary: sql, internal: inside, origin, projectId: projects.get(origin)!.id, secret, project: (one: string)=>Promise.resolve(projects.get(one) ?? null), now: ()=>clock });
  const consumerTechnical = new RootServiceTechnical(config(consumerOrigin)), publisherTechnical = new RootServiceTechnical(config(publisherOrigin));
  const connections = new Map<string, IServiceConnection>(); let runs = 0, beforeInstall: () => void = ()=>{}; let lastInstall: Request | null = null;
  let consumer: IServicesHost, publisher: IServicesHost;
  const send: typeof fetch = async (input, init)=>{
    const request = new Request(input, init), url = new URL(request.url);
    if (url.origin === consumerOrigin) return new ServiceHandshakeController(consumer).handleInstallations(request);
    if (url.origin === publisherOrigin && url.pathname === INSTALLATIONS_PATH) {
      lastInstall = request.clone(); return new ServiceHandshakeController(publisher).handleInstallations(request);
    }
    return Response.json({ services: [] });
  };
  consumer = { secret, technical: consumerTechnical, installations: null, connections: { get: (brand)=>Promise.resolve(connections.get(brand) ?? null), list: ()=>Promise.resolve([...connections.values()]), put: (value)=>{
    connections.set(value.brand, value); return Promise.resolve();
  }, remove: (brand)=>Promise.resolve(connections.delete(brand)), decline: ()=>Promise.resolve(), declined: ()=>Promise.resolve(new Set()) }, fetch: send, runAction: null, now: ()=>new Date(clock) };
  publisher = { secret, technical: publisherTechnical, connections: null, installations: new GuardedServiceInstallations(inside, { step: () => Promise.reject(new Error('Raw installation writes are forbidden')) }), fetch: send, now: ()=>new Date(clock), runAction: ()=>{
    runs++; beforeInstall(); return Promise.resolve(Response.json({ ok: true }));
  } };
  const session = { sub: person.id, via: 'https://idp.test', login: 'Shown', iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 600 };
  const connect = ()=>new ServiceManagementController(consumer).handleServices(new Request(consumerOrigin + SERVICES_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publisher: publisherOrigin, brand: 'assistant', version: '1.0.0', grant: ['@code'] }) }), { session, owner: true });
  const proof = async ()=> 'msp_' + await signToken({ aud: 'service-proof:consumer.test', jti: crypto.randomUUID(), publisher: publisherOrigin, brand: 'assistant', version: '1.0.0', grant: ['@code'], exp: Math.floor(clock / 1000) + 60 }, secret);
  return { primary, internal, sql, inside, projects, consumerOrigin, publisherOrigin, consumerTechnical, publisherTechnical, connect, proof, consumer, publisher,
    compose: (apply: () => void)=>{
      consumer = { ...consumer, composition: { attach: ()=>{
        apply(); return Promise.resolve(true);
      }, detach: ()=>Promise.resolve() } };
    },
    advance: (ms: number)=>{
      clock += ms;
    }, now: ()=>clock, hook: (value: () => void)=>{
      beforeInstall = value;
    }, runs: ()=>runs, replay: ()=>new ServiceHandshakeController(publisher).handleInstallations(lastInstall!.clone()) };
}
describe('Root technical service installation fences', ()=>{
  it('latches before publisher execution, consumes the proof once and commits only through private INTERNAL', async ()=>{
    const f = await fixture(); f.hook(()=>expect(f.primary.prepare('SELECT publisher_state FROM service_technical_attempts').get()!.publisher_state).toBe('claimed'));
    const response = await f.connect(); expect(response.status, await response.clone().text()).toBe(200);
    expect(f.runs()).toBe(1); expect(f.internal.prepare('SELECT * FROM mosetta_installations').all()).toHaveLength(1);
    expect(f.internal.prepare('SELECT * FROM root_service_technical_receipts').all()).toHaveLength(1);
    expect(f.primary.prepare('SELECT state,publisher_state FROM service_technical_attempts').get()).toMatchObject({ state: 'completed', publisher_state: 'completed' });
    await expect(f.replay()).rejects.toMatchObject({ status: 403 }); expect(f.runs()).toBe(1);
    expect(JSON.stringify(f.primary.prepare('SELECT * FROM service_technical_attempts').all())).not.toContain('msp_');
  });
  it('expires during service.install before hashing/INTERNAL commit and retains an uncertain retirement veto', async ()=>{
    const f = await fixture(); f.hook(()=>f.advance(300001)); const response = await f.connect(); expect(response.status).toBe(502);
    expect(f.runs()).toBe(1); expect(f.internal.prepare('SELECT * FROM mosetta_installations').all()).toHaveLength(0);
    expect(f.internal.prepare('SELECT * FROM root_service_technical_receipts').all()).toHaveLength(0);
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts').get()!.state).toBe('uncertain');
    // A newly signed default-service retry cannot bypass the unresolved original outcome.
    await expect(f.connect()).rejects.toMatchObject({ status: 503 }); expect(f.runs()).toBe(1);
    expect(f.primary.prepare(`SELECT p.id FROM projects p WHERE p.id=? ${SERVICE_TECHNICAL_PENDING_GUARD}`).get(f.projects.get(f.consumerOrigin)!.id)).toBeUndefined();
    expect(()=>f.primary.prepare('UPDATE projects SET status=\'deleting\' WHERE id=?').run(f.projects.get(f.publisherOrigin)!.id)).toThrow('Technical service I/O is pending');
  });
  it('rolls back the receipt and installation if the INTERNAL queue passes the original deadline', async ()=>{
    const f = await fixture(), batch = f.inside.batch; f.inside.batch = (statements)=>{
      f.advance(300001); return batch(statements);
    };
    expect((await f.connect()).status).toBe(502); expect(f.internal.prepare('SELECT * FROM mosetta_installations').all()).toHaveLength(0);
    expect(f.internal.prepare('SELECT * FROM root_service_technical_receipts').all()).toHaveLength(0);
  });
  it('does not rerun publisher code or duplicate installation after a lost committed INTERNAL reply', async ()=>{
    const f = await fixture(), batch = f.inside.batch; let sends = 0;
    f.inside.batch = async (statements)=>{
      await batch(statements); sends++; throw new Error('Committed reply lost');
    };
    expect((await f.connect()).status).toBe(502); await expect(f.replay()).rejects.toMatchObject({ status: 403 });
    await expect(f.connect()).rejects.toMatchObject({ status: 503 });
    expect(sends).toBe(1); expect(f.runs()).toBe(1); expect(f.internal.prepare('SELECT * FROM mosetta_installations').all()).toHaveLength(1);
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts').get()!.state).toBe('uncertain');
  });
  it('anchors an external publisher only to the local consumer and preserves literal destination pins', async ()=>{
    const f = await fixture(), publisher = 'https://foreign.example';
    const proof = 'msp_' + await signToken({ aud: 'service-proof:consumer.test', jti: crypto.randomUUID(), publisher, brand: 'assistant', version: '1.0.0', grant: ['@code'], exp: Math.floor(f.now() / 1000) + 60 }, 'fixture-private-technical-only');
    const attempt = await f.consumerTechnical.outgoing({ consumer: f.consumerOrigin, publisher, brand: 'assistant', version: '1.0.0', grant: ['@code'], proof });
    expect(f.primary.prepare('SELECT consumer_project_id,publisher_project_id,publisher_origin FROM service_technical_attempts').get()).toMatchObject({ consumer_project_id: f.projects.get(f.consumerOrigin)!.id, publisher_project_id: null, publisher_origin: publisher });
    await attempt.uncertain(); f.advance(60001); await expect(f.consumerTechnical.outgoing({ consumer: f.consumerOrigin, publisher, brand: 'assistant', version: '1.0.0', grant: ['@code'], proof })).rejects.toMatchObject({ status: 403 });
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts').get()!.state).toBe('uncertain');
  });
  it('refuses changed source generation or not-ready local projects before inserting any attempt', async ()=>{
    const f = await fixture(), attempt: IServiceTechnicalAttempt = { proofDigest: 'a'.repeat(64), consumer: f.projects.get(f.consumerOrigin)!, publisher: null, consumerOrigin: f.consumerOrigin, publisherOrigin: 'https://foreign.example', brand: 'assistant', version: '1.0.0', grant: [], expiresAtMs: f.now() + 60000 };
    f.primary.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id=?').run(attempt.consumer!.id);
    await expect(new SqlServiceTechnical(f.sql, f.now).begin(attempt)).rejects.toMatchObject({ status: 403 });
    const held = await fixture(true);
    await expect(new SqlServiceTechnical(held.sql, held.now).begin({ ...attempt, consumer: held.projects.get(held.consumerOrigin)!, expiresAtMs: held.now() + 60000 })).rejects.toMatchObject({ status: 403 });
    expect(f.primary.prepare('SELECT * FROM service_technical_attempts').all()).toHaveLength(0);
  });
  it('fails closed without the private technical adapter rather than writing raw installations', async ()=>{
    const f = await fixture(); const response = await new ServiceManagementController({ ...f.consumer, technical: null }).handleServices(new Request(f.consumerOrigin + SERVICES_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publisher: f.publisherOrigin, brand: 'assistant', version: '1.0.0', grant: [] }) }), { session: { sub: 'shown', via: 'display', login: 'Shown', iat: 0, exp: Math.floor(f.now() / 1000) + 600 }, owner: true });
    expect(response.status).toBe(501); expect(f.runs()).toBe(0); expect(f.primary.prepare('SELECT * FROM service_technical_attempts').all()).toHaveLength(0);
  });
  it('blocks a catalogue transition when a technical marker was inserted after preflight', async () => {
    const f = await projectIoFixture(); await f.engine.open(f.operation);
    const intent: IServiceTechnicalAttempt = { proofDigest: '1'.repeat(64), consumer: { id: f.projectId, sourceKey: f.operation.target.sourceKey, generation: f.operation.target.sourceGeneration }, publisher: null,
      consumerOrigin: 'https://project.test', publisherOrigin: 'https://foreign.example', brand: 'assistant', version: '1.0.0', grant: [], expiresAtMs: f.now() + 60000 };
    const original = f.sql.batch; let raced = false;
    f.sql.batch = async (statements) => {
      if (!raced) {
        raced = true; await new SqlServiceTechnical(f.sql, f.now).begin(intent);
      } return original(statements);
    };
    const generation = f.db.prepare('SELECT source_generation FROM project_resource_catalogues WHERE project_id=?').get(f.projectId)!.source_generation;
    await expect(new SqlProjectCataloguePublish(f.sql, f.operation, f.read, f.now).begin()).rejects.toMatchObject({ status: 503 });
    expect(f.db.prepare('SELECT * FROM project_io_catalogues').all()).toHaveLength(0);
    expect(f.db.prepare('SELECT source_generation FROM project_resource_catalogues WHERE project_id=?').get(f.projectId)!.source_generation).toBe(generation);
    expect(f.db.prepare('SELECT state FROM service_technical_attempts').get()!.state).toBe('active');
  });
  it('rejects a technical attempt after a catalogue phase has already claimed its generation', async () => {
    const f = await projectIoFixture(); await f.engine.open(f.operation);
    await new SqlProjectCataloguePublish(f.sql, f.operation, f.read, f.now).begin();
    const intent: IServiceTechnicalAttempt = { proofDigest: '2'.repeat(64), consumer: { id: f.projectId, sourceKey: f.operation.target.sourceKey, generation: f.operation.target.sourceGeneration + 1 }, publisher: null,
      consumerOrigin: 'https://project.test', publisherOrigin: 'https://foreign.example', brand: 'assistant', version: '1.0.0', grant: [], expiresAtMs: f.now() + 60000 };
    await expect(new SqlServiceTechnical(f.sql, f.now).begin(intent)).rejects.toMatchObject({ status: 403 });
    expect(f.db.prepare('SELECT * FROM service_technical_attempts').all()).toHaveLength(0);
  });
  it('claims a concurrently confirmed proof once without poisoning the winning claim', async () => {
    const f = await fixture(), proof = await f.proof();
    const input = { consumer: f.consumerOrigin, publisher: f.publisherOrigin, brand: 'assistant', version: '1.0.0', grant: ['@code'], proof };
    const attempt = await f.consumerTechnical.outgoing(input);
    const contenders = await Promise.allSettled([f.publisherTechnical.incoming({ ...input, expiresAtMs: (Math.floor(f.now() / 1000) + 60) * 1000 }), f.publisherTechnical.incoming({ ...input, expiresAtMs: (Math.floor(f.now() / 1000) + 60) * 1000 })]);
    const winners = contenders.filter((one)=>one.status === 'fulfilled'); expect(winners).toHaveLength(1);
    expect(contenders.filter((one)=>one.status === 'rejected')).toHaveLength(1);
    const winner = winners[0]; if (winner.status !== 'fulfilled') throw new Error('Missing winning claim');
    await winner.value.refuse(); await attempt.finish();
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts').get()!.state).toBe('completed');
  });
  it('anchors a confirmed foreign consumer to the real local publisher without inventing a project', async () => {
    const f = await fixture(), consumer = 'https://foreign.example';
    const publisher = { ...f.publisher, fetch: ()=>Promise.resolve(Response.json({ publisher: f.publisherOrigin, brand: 'assistant', version: '1.0.0', grant: [], expiresAtMs: f.now() + 60000 })) };
    const response = await new ServiceHandshakeController(publisher).handleInstallations(new Request(f.publisherOrigin + INSTALLATIONS_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ consumer, brand: 'assistant', version: '1.0.0', grant: [], proof: 'msp_foreign-origin-confirmed' }) }));
    expect(response.status).toBe(200); expect(f.runs()).toBe(1);
    expect(f.primary.prepare('SELECT consumer_project_id,publisher_project_id,consumer_origin,state FROM service_technical_attempts').get()).toMatchObject({ consumer_project_id: null, publisher_project_id: f.projects.get(f.publisherOrigin)!.id, consumer_origin: consumer, state: 'completed' });
    expect(f.primary.prepare('SELECT * FROM projects').all()).toHaveLength(2);
  });
  it('removes an MSI installation through the bounded technical writer without any human pass', async () => {
    const f = await fixture(); expect((await f.connect()).status).toBe(200);
    const reader = new GuardedServiceInstallations(f.inside, { step: ()=>Promise.reject(new Error('This reader cannot write')) });
    const installation = (await reader.list())[0]; await f.publisherTechnical.remove(installation);
    expect((await reader.byId(installation.id))!.status).toBe('removed');
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts WHERE state=\'completed\'').all()).toHaveLength(2);
  });
  it('preserves a concurrent MSI status change by rolling back the later INTERNAL receipt and update', async () => {
    const f = await fixture(); expect((await f.connect()).status).toBe(200);
    const reader = new GuardedServiceInstallations(f.inside, { step: ()=>Promise.reject(new Error('This reader cannot write')) });
    const installation = (await reader.list())[0], batch = f.inside.batch;
    f.inside.batch = (statements)=>{
      f.internal.prepare('UPDATE mosetta_installations SET status=\'revoked\' WHERE id=?').run(installation.id); return batch(statements);
    };
    await expect(f.publisherTechnical.remove(installation)).rejects.toMatchObject({ status: 503 });
    expect((await reader.byId(installation.id))!.status).toBe('revoked');
    expect(f.internal.prepare('SELECT * FROM root_service_io_receipts').all()).toHaveLength(1);
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts WHERE state=\'uncertain\'').all()).toHaveLength(1);
  });
  it('holds source generation across INTERNAL I/O and releases it before the separately guarded composition phase', async () => {
    const f = await fixture(), batch = f.inside.batch, project = f.projects.get(f.consumerOrigin)!;
    f.inside.batch = (statements)=>{
      expect(()=>f.primary.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id=?').run(project.id)).toThrow('Technical source is busy');
      return batch(statements);
    };
    f.compose(()=>f.primary.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id=?').run(project.id));
    const response = await f.connect(); expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ composed: true });
    expect(f.primary.prepare('SELECT source_generation FROM project_resource_catalogues WHERE project_id=?').get(project.id)!.source_generation).toBe(project.generation + 1);
    expect(f.primary.prepare('SELECT state FROM service_technical_attempts').get()!.state).toBe('completed');
  });
  it('finishes the new handshake before separately fencing cleanup of the replaced MSI installation', async () => {
    const f = await fixture(); expect((await f.connect()).status).toBe(200); expect((await f.connect()).status).toBe(200);
    expect(f.internal.prepare('SELECT status FROM mosetta_installations ORDER BY status').all()).toEqual([{ status: 'active' }, { status: 'removed' }]);
    expect(f.primary.prepare('SELECT * FROM service_technical_attempts WHERE state<>\'completed\'').all()).toHaveLength(0);
    expect(f.runs()).toBe(2);
  });
});
