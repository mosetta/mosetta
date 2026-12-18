import { projectId, retirementIntent, seed } from '../helpers/retirementFixture.mjs';
import { databaseOf } from '../../../server-action/src/server/database.ts';
import { REGISTRY_MIGRATIONS } from '../../../tenancy/src/migrations.ts';
import { SqlProjectRetirements } from '../../../tenancy/src/projects/sqlProjectRetirements.ts';

export { ProjectDatabase } from '../../../workerd/src/database.ts';

const migrationName = '0007_project_retirement_guard';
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
    await repository.completePurge(projectId);
    await repository.completePurge(projectId);
    const retained = await repository.read(projectId);
    const projects = await db.query('SELECT id,status FROM projects ORDER BY id', []);
    const catalogues = await db.query('SELECT project_id,source_generation FROM project_resource_catalogues ORDER BY project_id', []);
    return Response.json({ upgraded, repeatedUpgrade, stale, humanRefusal, rolledBack: rolledBack.rows, published, retained, projects: projects.rows, catalogues: catalogues.rows });
  },
};
