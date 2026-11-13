// Making a site to move another one in, and a site's icon, as the cabinet's own code answers them
// (apps/cabinet tiles/start moveInLogic, tiles/site siteIconLogic) — over the registry's port and a
// bucket, here in memory.
import { describe, expect, it } from 'vitest';
import { MemoryGithubInstallations, MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import type { IContentStore, IProvisioning } from '../../cloudflare/src/provisioning';
import { moveIn, RESOURCES_SEED_KEY } from '../../../apps/cabinet/tiles/start/moveInLogic';
import type { IIconBrief } from '../../../apps/cabinet/tiles/start/moveInLogic';
import { setSiteIcon } from '../../../apps/cabinet/tiles/site/siteIconLogic';

const owner = { via: 'github', login: 'Octocat' };

/** a platform in memory: the registry, one bucket — a project's store is its folder — and the template */
async function platform() {
  const registry = new MemoryRegistry();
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
  await registry.setProjectLimit({ via: 'github', login: 'platform' }, 5);
  const template = await registry.create({ subdomain: 'tmpl-site', owner: { via: 'github', login: 'platform' }, status: 'active' });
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
    const world = { p, installations: new MemoryGithubInstallations() };
    expect(await moveIn(world, owner, 'acme', { from: 'javascript:alert(1)' }), 'no web address — and no site made').toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect((await registry.listFor(owner)).length).toBe(0);

    const made = await moveIn(world, owner, 'acme', { from: 'acme.com', about: 'A shop' });
    if (!made.ok) throw new Error(made.message);
    expect(made).toMatchObject({ host: 'acme.mosetta.app', workbench: 'https://acme.mosetta.app/workbench?onboarding=1', onboarding: true });
    const prefix = (await registry.byId(made.id))!.storage.prefix;
    expect(JSON.parse(objects.get(`${prefix}task.json`)!), 'the task made of their word, for them alone').toMatchObject({
      by: 'Octocat', from: 'https://acme.com/', task: expect.stringMatching(/I am moving my site to mosetta[\s\S]*In my own words: A shop/) as string,
    });
    expect(objects.has(`${prefix}onboarding.json`), 'nothing else waits there').toBe(false);
    expect(JSON.parse(objects.get(`${prefix}notes.json`)!), 'its first notes').toMatchObject({ rev: 1, by: 'Octocat', text: expect.stringContaining('Moved in from https://acme.com/') as string });
    expect(objects.get(`${prefix}pages/home/page.json`), 'the template\'s content copied in').toBe('{"live":1}');
    expect(await moveIn(world, owner, 'acme', { from: 'acme.com' }), 'the address is taken').toMatchObject({ ok: false, code: 'SUBDOMAIN_TAKEN' });
  });

  it('leaves its repository and old address for the site\'s memory to link — a repository through the person\'s own installation only', async () => {
    const { registry, objects, p } = await platform();
    await registry.setProjectLimit(owner, 2);
    const installations = new MemoryGithubInstallations();
    await installations.add(owner, { installationId: 7, account: 'Octocat', createdAt: '2026-11-05T00:00:00Z' });
    const world = { p, installations };
    const seedOf = async (id: string) => (JSON.parse(objects.get(`${(await registry.byId(id))!.storage.prefix}${RESOURCES_SEED_KEY}`)!) as { id: string; title: string; addedBy: { login: string } }[]);
    const acme = await moveIn(world, owner, 'acme', { from: 'acme.com', repository: { fullName: 'Octocat/acme-site', installationId: 7 } });
    if (!acme.ok) throw new Error(acme.message);
    expect((await seedOf(acme.id)).map((r) => [r.id, r.title, r.addedBy.login])).toEqual([
      ['github:octocat/acme-site', 'Octocat/acme-site', 'Octocat'],
      ['web:https://acme.com/', 'acme.com', 'Octocat'],
    ]);
    const other = await moveIn(world, owner, 'other', { from: 'other.com', repository: { fullName: 'mallory/secret', installationId: 99 } });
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
    const world = {
      p,
      installations: new MemoryGithubInstallations(),
      icon: (_project: IProjectRecord, brief: IIconBrief) => {
        briefs.push(brief);
        return Promise.reject(new Error('the model is away'));
      },
    };
    const made = await moveIn(world, owner, 'acme', { from: 'acme.com', about: 'A shop', facts: { icon: 'https://acme.com/favicon.ico', colors: ['#111', 3], title: 'Acme' } });
    expect(made.ok).toBe(true);
    expect(briefs).toEqual([{ url: 'https://acme.com/favicon.ico', about: 'A shop — Acme', colors: ['#111'] }]);
  });
});

describe('a site\'s icon, as the cabinet\'s own code', () => {
  it('any member sets it — drawn, copied from an address, removed; a stranger\'s site is not theirs', async () => {
    const { registry } = await platform();
    await registry.setProjectLimit(owner, 1);
    const made = await registry.create({ subdomain: 'acme', owner, status: 'active' });
    if (!made.ok) throw new Error('not made');
    const asked: string[] = [];
    let drawable = true;
    const world = {
      registry,
      iconOf: () => Promise.resolve({
        set: (url: string | null) => registry.setIcon(made.project.id, url),
        draw: () => {
          asked.push('draw');
          return Promise.resolve(drawable ? 'https://cdn.example/icons/drawn.svg' : null);
        },
        from: (url: string) => {
          asked.push(`from ${url}`);
          return url.startsWith('https://x.example/') ? Promise.resolve('https://cdn.example/icons/copied.png') : Promise.reject(new Error(`${url} answered 404`));
        },
      }),
    };
    expect(await setSiteIcon(world, owner, { id: made.project.id, draw: true })).toEqual({ ok: true, icon: 'https://cdn.example/icons/drawn.svg' });
    expect((await registry.byId(made.project.id))!.icon).toBe('https://cdn.example/icons/drawn.svg');
    expect(await setSiteIcon(world, owner, { id: made.project.id, url: 'https://x.example/i.png' })).toEqual({ ok: true, icon: 'https://cdn.example/icons/copied.png' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, url: 'https://gone.example/i.png' }), 'a picture that cannot be had is the answer').toMatchObject({ ok: false, code: 'BAD_PICTURE' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, url: 'https://gone.example/i.png', draw: true }), 'unless a drawing was asked in its place').toMatchObject({ ok: true, icon: 'https://cdn.example/icons/drawn.svg' });
    drawable = false;
    expect(await setSiteIcon(world, owner, { id: made.project.id, draw: true })).toMatchObject({ ok: false, code: 'NOT_DRAWN' });
    expect(await setSiteIcon(world, owner, { id: made.project.id })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, remove: true })).toEqual({ ok: true, icon: null });
    expect(await setSiteIcon(world, { via: 'github', login: 'mallory' }, { id: made.project.id, remove: true }), 'not theirs').toMatchObject({ ok: false, code: 'NO_SUCH_PROJECT' });
    expect(asked).toEqual(['draw', 'from https://x.example/i.png', 'from https://gone.example/i.png', 'from https://gone.example/i.png', 'draw', 'draw']);
  });
});
