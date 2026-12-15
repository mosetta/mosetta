// Exercise the actual Root provisioning path used by the platform palette.
import { describe, expect, it, vi } from 'vitest';
import { PlatformGithub } from '../../host-platform/src/authorities/platform/platformGithub';
import { portablePlatformRuntimeOf } from '../../host-platform/src/orchestrators/platformRuntime';
import { creationFixture } from './platformCreationFixture';

async function setup() {
  const f = await creationFixture();
  const identity = await f.actor.identity(true);
  const { proof } = identity;
  const setting = vi.fn(() => Promise.resolve(null));
  const runtime = await portablePlatformRuntimeOf({
    projectId: f.projectId,
    personId: f.person.id,
    sessionId: proof.sessionId,
    tokenId: proof.tokenId,
    expiresAtMs: proof.expiresAt * 1000,
    credential: f.tokens.accessToken,
    sourcePolicy: f.bound,
    admission: f.bound.admission,
  }, {
    ...f.runtime,
    creation: () => f.runtime,
    cabinetProjectId: f.projectId,
    setting,
    provisioning: {
      registry: f.registry,
      templateSubdomain: 'project',
      projectsDomain: 'mosetta.app',
      platformDomain: null,
      contentOf: () => {
        throw new Error('Unexpected raw content access');
      },
    },
    removeProject: () => Promise.reject(new Error('Unexpected project removal')),
  });
  const moveIn = (given: Record<string, unknown>, id = 'request-acme') => runtime.moveIn!(identity, id, 'acme', given);
  return { ...f, moveIn, setting };
}

describe('platform move-in', () => {
  it('rejects invalid addresses before provisioning', async () => {
    const f = await setup();
    await expect(f.moveIn({ from: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await f.ledger().inspect('request-acme')).toBeNull();
  });

  it('seeds the personal task once and resumes only the original request', async () => {
    const f = await setup();
    const given = { from: 'acme.com', about: 'A shop' };
    const made = await f.moveIn(given);
    expect(made).toMatchObject({ host: 'acme.mosetta.app', workbench: 'https://acme.mosetta.app/workbench?onboarding=1', onboarding: true });
    expect(await f.moveIn(given)).toEqual(made);
    await expect(f.moveIn({ ...given, about: 'Changed' })).rejects.toMatchObject({ code: 'CONFLICT' });
    const tasks = f.db.prepare('SELECT person_id, payload_json FROM personal_memory_tasks WHERE project_id=?').all(made.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].person_id).toBe(f.person.id);
    expect(JSON.parse(String(tasks[0].payload_json))).toMatchObject({
      by: f.person.id, from: 'https://acme.com/', task: expect.stringMatching(/I am moving my site to mosetta[\s\S]*In my own words: A shop/) as string,
    });
    const home = f.db.prepare('SELECT scope_id FROM resource_ownership WHERE project_id=? AND lookup_key=\'pages/home\'').get(made.id);
    expect(home?.scope_id).toBe('common');
  });

  it('seeds only the verified repository, source website and project notes in private storage', async () => {
    const f = await setup();
    const repository = { fullName: 'org/store', installationId: 7 };
    const github = vi.spyOn(PlatformGithub.prototype, 'repositories').mockResolvedValue([
      { ...repository, defaultBranch: 'main', private: true, description: null },
    ]);
    try {
      const made = await f.moveIn({ from: 'acme.com', about: 'A shop', repository });
      const entries = f.dbs.get(made.id)!.prepare('SELECT payload_json FROM root_project_memory_documents').all();
      const documents = entries.map((row) => JSON.parse(String(row.payload_json)) as unknown);
      expect(documents).toHaveLength(3);
      expect(documents).toContainEqual(expect.objectContaining({ link: { kind: 'github', ...repository } }));
      expect(documents).toContainEqual(expect.objectContaining({ link: { kind: 'web', url: 'https://acme.com/' } }));
      expect(documents).toContainEqual(expect.objectContaining({ by: f.person.login, text: expect.stringContaining('Moved in from https://acme.com/') as string }));
    } finally {
      github.mockRestore();
    }
  });

  it('does not seed a repository outside the person’s installations', async () => {
    const f = await setup();
    await expect(f.moveIn({ from: 'acme.com', repository: { fullName: 'mallory/secret', installationId: 99 } })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await f.ledger().inspect('request-acme')).toBeNull();
  });

  it('keeps the new site usable when icon generation is unavailable', async () => {
    const f = await setup();
    const made = await f.moveIn({ from: 'acme.com', about: 'Shop', facts: { title: 'Shop', colors: ['#fff', 1] } });
    expect(made.onboarding).toBe(true);
    expect((await f.registry.byId(made.id))?.ready).toBe(true);
    expect(f.setting).toHaveBeenCalledWith('site', 'ICON_MODEL');
  });
});
