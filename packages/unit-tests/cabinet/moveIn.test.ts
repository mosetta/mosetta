// Making a site to move another one in, and a site's icon, as the cabinet's own code answers them
// (apps/cabinet tiles/start moveInLogic, tiles/site siteIconLogic and siteIconStore) — over the
// registry's port and a bucket, here in memory.
import { describe, expect, it } from 'vitest';
import { MemoryGithubInstallations, MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import type { IContentStore, IProvisioning } from '../../host-platform/src/platform';
import { MoveInService, RESOURCES_SEED_KEY } from '../../../apps/cabinet/tiles/start/moveInLogic';
import type { IIconBrief } from '../../../apps/cabinet/tiles/start/moveInLogic';

const owner = { id: 'u_octocat', via: 'github', login: 'Octocat' };
const operator = { id: 'u_platform', via: 'github', login: 'platform' };
const mallory = { id: 'u_mallory', via: 'github', login: 'mallory' };

/** a platform in memory: the registry, one bucket — a project's store is its folder — and the template */
async function platform() {
  const registry = new MemoryRegistry({ people: [owner, operator, mallory] });
  const objects = new Map<string, string>();
  const storeOf = (project: IProjectRecord): IContentStore => ({
    list: (prefix) => Promise.resolve([...objects.keys()].filter((k) => k.startsWith(`${project.storage.prefix}${prefix}`)).map((k) => ({ key: k.slice(project.storage.prefix.length) }))),
    get: (key) => {
      const body = objects.get(`${project.storage.prefix}${key}`);
      return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body));
    },
    put: (key, body) => {
      objects.set(`${project.storage.prefix}${key}`, body);
      return Promise.resolve(new Response(null, { status: 200 }));
    },
    delete: (key) => Promise.resolve(new Response(null, { status: objects.delete(`${project.storage.prefix}${key}`) ? 204 : 404 })),
  });
  await registry.setProjectLimit(operator, 5);
  const template = await registry.create({ subdomain: 'tmpl-site', owner: operator, status: 'active' });
  if (!template.ok) throw new Error('no template');
  objects.set(`${template.project.storage.prefix}pages/home/page.json`, '{"live":1}');
  const p: IProvisioning = {
    registry,
    contentOf: storeOf,
    removalOf: (project) => [storeOf(project)],
    templateSubdomain: 'tmpl-site',
    projectsDomain: 'mosetta.app',
    platformDomain: null,
  };
  return { registry, objects, p };
}

describe('moving a site in, as the cabinet\'s own code', () => {
  it('the person\'s word waits in the new site\'s content, its notes are written, its workbench is where to go', async () => {
    const { registry, objects, p } = await platform();
    await registry.setProjectLimit(owner, 3);
    const service = new MoveInService({ p, installations: new MemoryGithubInstallations() });
    expect(await service.execute({ person: owner, subdomain: 'acme', given: { from: 'javascript:alert(1)' } }), 'no web address — and no site made').toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect((await registry.listFor(owner)).length).toBe(0);

    const made = await service.execute({ person: owner, subdomain: 'acme', given: { from: 'acme.com', about: 'A shop' } });
    if (!made.ok) throw new Error(made.message);
    expect(made).toMatchObject({ host: 'acme.mosetta.app', workbench: 'https://acme.mosetta.app/workbench?onboarding=1', onboarding: true });
    const prefix = (await registry.byId(made.id))!.storage.prefix;
    expect(JSON.parse(objects.get(`${prefix}task.json`)!), 'the task made of their word, for them alone').toMatchObject({
      by: 'u_octocat', from: 'https://acme.com/', task: expect.stringMatching(/I am moving my site to mosetta[\s\S]*In my own words: A shop/) as string,
    });
    expect(objects.has(`${prefix}onboarding.json`), 'nothing else waits there').toBe(false);
    expect(JSON.parse(objects.get(`${prefix}notes.json`)!), 'its first notes').toMatchObject({ rev: 1, by: 'Octocat', text: expect.stringContaining('Moved in from https://acme.com/') as string });
    expect(JSON.parse(objects.get(`${prefix}pages/home/page.json`)!), 'new resources belong to the new project Common').toEqual({ live: 1, scopeId: 'common', accessVersion: 1 });
    expect(await service.execute({ person: owner, subdomain: 'acme', given: { from: 'acme.com' } }), 'the address is taken').toMatchObject({ ok: false, code: 'SUBDOMAIN_TAKEN' });
  });

  it('leaves its repository and old address for the site\'s memory to link — a repository through the person\'s own installation only', async () => {
    const { registry, objects, p } = await platform();
    await registry.setProjectLimit(owner, 2);
    const installations = new MemoryGithubInstallations();
    await installations.add(owner, { installationId: 7, account: 'Octocat', createdAt: '2026-11-05T00:00:00Z' });
    const service = new MoveInService({ p, installations });
    const seedOf = async (id: string) => (JSON.parse(objects.get(`${(await registry.byId(id))!.storage.prefix}${RESOURCES_SEED_KEY}`)!) as { id: string; title: string; addedBy: { login: string } }[]);
    const acme = await service.execute({ person: owner, subdomain: 'acme', given: { from: 'acme.com', repository: { fullName: 'Octocat/acme-site', installationId: 7 } } });
    if (!acme.ok) throw new Error(acme.message);
    expect((await seedOf(acme.id)).map((r) => [r.id, r.title, r.addedBy.login])).toEqual([
      ['github:octocat/acme-site', 'Octocat/acme-site', 'Octocat'],
      ['web:https://acme.com/', 'acme.com', 'Octocat'],
    ]);
    const other = await service.execute({ person: owner, subdomain: 'other', given: { from: 'other.com', repository: { fullName: 'mallory/secret', installationId: 99 } } });
    if (!other.ok) throw new Error(other.message);
    expect((await seedOf(other.id)).map((r) => r.id), 'not the person\'s installation: not linked').toEqual(['web:https://other.com/']);
    const prefix = (await registry.byId(other.id))!.storage.prefix;
    expect(JSON.parse(objects.get(`${prefix}task.json`)!).task, 'and dropped from the task').not.toContain('mallory/secret');
    expect(JSON.parse(objects.get(`${(await registry.byId(acme.id))!.storage.prefix}task.json`)!).task, 'the person\'s own is read first').toContain('the repository Octocat/acme-site');
  });

  it('its icon starts from the old site\'s favicon and colours — and a failing icon never stops the site', async () => {
    const { registry, p } = await platform();
    await registry.setProjectLimit(owner, 2);
    const briefs: IIconBrief[] = [];
    const service = new MoveInService({
      p,
      installations: new MemoryGithubInstallations(),
      icon: (_project: IProjectRecord, brief: IIconBrief) => {
        briefs.push(brief);
        return Promise.reject(new Error('the model is away'));
      },
    });
    const made = await service.execute({ person: owner, subdomain: 'acme', given: { from: 'acme.com', about: 'A shop', facts: { icon: 'https://acme.com/favicon.ico', colors: ['#111', 3], title: 'Acme' } } });
    expect(made.ok).toBe(true);
    expect(briefs).toEqual([{ url: 'https://acme.com/favicon.ico', about: 'A shop — Acme', colors: ['#111'] }]);
  });

  it('executes directly via MoveInService OOP class', async () => {
    const { registry, p } = await platform();
    await registry.setProjectLimit(owner, 1);
    const service = new MoveInService({ p, installations: new MemoryGithubInstallations() });
    const result = await service.execute({ person: owner, subdomain: 'shop', given: { from: 'shop.example', about: 'Store' } });
    expect(result).toMatchObject({ ok: true, host: 'shop.mosetta.app', onboarding: true });
    expect(MoveInService.iconBriefOf({ title: 'Shop', colors: ['#fff'] }, 'Store')).toEqual({
      url: null,
      about: 'Store — Shop',
      colors: ['#fff'],
    });
  });
});
