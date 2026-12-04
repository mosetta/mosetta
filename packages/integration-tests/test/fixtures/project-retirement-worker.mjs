import { databaseOf } from '../../../server-action/src/server/database.ts';
import { REGISTRY_MIGRATIONS } from '../../../tenancy/src/migrations.ts';
import { SqlProjectRetirements } from '../../../tenancy/src/projects/sqlProjectRetirements.ts';

export { ProjectDatabase } from '../../../workerd/src/database.ts';

const migrationName = '0007_project_retirement_guard';
const projectId = 'retirement-fixture';
const project = {
  id: projectId,
  subdomain: projectId,
  namespace: projectId,
  status: 'active',
  mode: 'shared',
  ready: true,
  storage: { bucket: null, prefix: 'fixture/' },
};

async function seed(db, now) {
  await db.query(`INSERT INTO users (id,via,login,created_at) VALUES ('owner','fixture','owner','fixture');
    INSERT INTO identities (user_id,issuer,subject,login,created_at) VALUES ('owner','fixture','owner','owner','fixture');
    INSERT INTO projects (id,subdomain,status,mode,storage_prefix,created_at) VALUES
      ('retirement-fixture','retirement-fixture','active','shared','fixture/','fixture'),
      ('unrelated','unrelated','active','shared','unrelated/','fixture');
    INSERT INTO project_access_versions (project_id) VALUES ('retirement-fixture');
    INSERT INTO root_source_deployments VALUES ('fixture-deployment',1,1);
    INSERT INTO root_source_pins (deployment_id,slot,pin_id,module_id,path,integrity,source_url,enabled)
      VALUES ('fixture-deployment','platform','fixture-pin','fixture','fixture','fixture','fixture',1);`, []);
  await db.query("INSERT INTO identity_sessions (id,person_id,kind,label,created_at,expires_at) VALUES ('session','owner','session','fixture',?,?)", [Math.floor(now / 1000) - 60, Math.floor(now / 1000) + 60]);
  await db.query("UPDATE project_resource_catalogues SET source_key='fixture-source', revision=1, operations_hash='fixture-hash', operations_json='[]', checked_at_ms=?, expires_at_ms=? WHERE project_id=?", [now, now + 60_000, projectId]);
}

function retirementIntent(now, deploymentRevision) {
  return {
    id: 'fixture-retirement',
    nonce: 'fixture-nonce',
    credentialKey: 'fixture-credential',
    digest: 'fixture-digest',
    cabinetProjectId: 'cabinet',
    templateProjectId: 'template',
    project,
    check: {
      sourcePolicy: { deploymentId: 'fixture-deployment', slot: 'platform', pinId: 'fixture-pin', revision: deploymentRevision },
      proof: { personId: 'owner', sessionId: 'session', kind: 'session', issuedAt: Math.floor(now / 1000), expiresAt: Math.floor(now / 1000) + 60 },
      catalogue: { sourceKey: 'fixture-source', sourceGeneration: 1, revision: 1, hash: 'fixture-hash' },
      accessRevision: 1,
      checkedAtMs: now,
      sourceDeadlineMs: now + 60_000,
      decisionDeadlineMs: now + 60_000,
      cacheable: true,
    },
  };
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/test') return new Response(null, { status: 404 });
    const namespace = env.PROJECT_DATABASE;
    const db = namespace.get(namespace.idFromName('retirement-guard'));
    const migrationIndex = REGISTRY_MIGRATIONS.findIndex((migration) => migration.name === migrationName);
    await db.migrate(REGISTRY_MIGRATIONS.slice(0, migrationIndex));
    const now = Date.now();
    await seed(db, now);
    const upgraded = await db.migrate(REGISTRY_MIGRATIONS);
    const repeatedUpgrade = await db.migrate(REGISTRY_MIGRATIONS);
    const repository = new SqlProjectRetirements(databaseOf(db));
    const deployment = await db.query("SELECT revision FROM root_source_deployments WHERE deployment_id='fixture-deployment'", []);
    const intent = retirementIntent(now, deployment.rows[0][0]);
    const stale = await repository.retire({ ...intent, check: { ...intent.check, accessRevision: 2 } });
    await db.query("UPDATE identities SET subject=NULL WHERE user_id='owner'", []);
    let humanRefusal;
    try {
      await repository.retire(intent);
    } catch (error) {
      humanRefusal = error.code;
    }
    const rolledBack = await db.query('SELECT p.status,c.source_generation FROM projects p JOIN project_resource_catalogues c ON c.project_id=p.id WHERE p.id=?', [projectId]);
    await db.query("UPDATE identities SET subject='owner' WHERE user_id='owner'", []);
    const published = await repository.retire(intent);
    const retained = await repository.read(projectId);
    const projects = await db.query('SELECT id,status FROM projects ORDER BY id', []);
    const catalogues = await db.query('SELECT project_id,source_generation FROM project_resource_catalogues ORDER BY project_id', []);
    return Response.json({ upgraded, repeatedUpgrade, stale, humanRefusal, rolledBack: rolledBack.rows, published, retained, projects: projects.rows, catalogues: catalogues.rows });
  },
};
