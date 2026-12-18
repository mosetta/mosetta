export const projectId = 'retirement-fixture';
const project = {
  id: projectId,
  subdomain: projectId,
  namespace: projectId,
  status: 'active',
  mode: 'shared',
  ready: true,
  storage: { bucket: null, prefix: 'projects/retirement-fixture/' },
};

export async function seed(db, now) {
  await db.query(`INSERT INTO users (id,via,login,created_at) VALUES ('owner','fixture','owner','fixture');
    INSERT INTO identities (user_id,issuer,subject,login,created_at) VALUES ('owner','fixture','owner','owner','fixture');
    INSERT INTO projects (id,subdomain,status,mode,storage_prefix,created_at) VALUES
      ('retirement-fixture','retirement-fixture','active','shared','projects/retirement-fixture/','fixture'),
      ('unrelated','unrelated','active','shared','unrelated/','fixture');
    INSERT INTO project_access_versions (project_id) VALUES ('retirement-fixture');
    INSERT INTO root_source_deployments VALUES ('fixture-deployment',1,1);
    INSERT INTO root_source_pins (deployment_id,slot,pin_id,module_id,path,integrity,source_url,enabled)
      VALUES ('fixture-deployment','platform','fixture-pin','fixture','fixture','fixture','fixture',1);`, []);
  await db.query("INSERT INTO identity_sessions (id,person_id,kind,label,created_at,expires_at) VALUES ('session','owner','session','fixture',?,?)", [Math.floor(now / 1000) - 60, Math.floor(now / 1000) + 60]);
  await db.query("UPDATE project_resource_catalogues SET source_key='fixture-source', revision=1, operations_hash='fixture-hash', operations_json='[]', checked_at_ms=?, expires_at_ms=? WHERE project_id=?", [now, now + 60_000, projectId]);
}

export function retirementIntent(now, deploymentRevision) {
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
