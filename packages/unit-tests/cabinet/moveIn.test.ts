// Making a site to move another one in, and a site's icon, as the cabinet's own code answers them
// (apps/cabinet tiles/start moveInLogic, tiles/site siteIconLogic and siteIconStore) — over the
// registry's port and a bucket, here in memory.
import { describe, expect, it } from 'vitest';
import { MemoryGithubInstallations, MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import type { IContentStore, IProvisioning } from '../../cloudflare/src/provisioning';
import { moveIn, RESOURCES_SEED_KEY } from '../../../apps/cabinet/tiles/start/moveInLogic';
import type { IIconBrief } from '../../../apps/cabinet/tiles/start/moveInLogic';
import { carryIcons, setSiteIcon } from '../../../apps/cabinet/tiles/site/siteIconLogic';
import { siteIconOver } from '../../../apps/cabinet/tiles/site/siteIconStore';
import { accountOf } from '../../cloudflare/src/provisioning';
import { svgIcon } from '../../content/src/siteIcon';
import type { TSiteIconPicture } from '../../content/src/siteIcon';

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
    const world = { p, installations: new MemoryGithubInstallations() };
    expect(await moveIn(world, owner, 'acme', { from: 'javascript:alert(1)' }), 'no web address — and no site made').toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect((await registry.listFor(owner)).length).toBe(0);

    const made = await moveIn(world, owner, 'acme', { from: 'acme.com', about: 'A shop' });
    if (!made.ok) throw new Error(made.message);
    expect(made).toMatchObject({ host: 'acme.mosetta.app', workbench: 'https://acme.mosetta.app/workbench?onboarding=1', onboarding: true });
    const prefix = (await registry.byId(made.id))!.storage.prefix;
    expect(JSON.parse(objects.get(`${prefix}task.json`)!), 'the task made of their word, for them alone').toMatchObject({
      by: 'u_octocat', from: 'https://acme.com/', task: expect.stringMatching(/I am moving my site to mosetta[\s\S]*In my own words: A shop/) as string,
    });
    expect(objects.has(`${prefix}onboarding.json`), 'nothing else waits there').toBe(false);
    expect(JSON.parse(objects.get(`${prefix}notes.json`)!), 'its first notes').toMatchObject({ rev: 1, by: 'Octocat', text: expect.stringContaining('Moved in from https://acme.com/') as string });
    expect(JSON.parse(objects.get(`${prefix}pages/home/page.json`)!), 'new resources belong to the new project Common').toEqual({ live: 1, scopeId: 'common', accessVersion: 1 });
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
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#123"/></svg>';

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
        keep: (picture: TSiteIconPicture) => {
          asked.push(`keep ${picture.type}`);
          return Promise.resolve(`https://acme.mosetta.app/favicon.ico?i=${picture.type === 'image/png' ? 'aaaaaaaaaaaa' : 'bbbbbbbbbbbb'}`);
        },
        remove: () => {
          asked.push('remove');
          return Promise.resolve();
        },
        draw: () => {
          asked.push('draw');
          return Promise.resolve(drawable ? SVG : null);
        },
      }),
      fetched: (url: string): Promise<TSiteIconPicture> => {
        asked.push(`from ${url}`);
        return url.startsWith('https://x.example/') ? Promise.resolve({ type: 'image/png', base64: 'iVBORw==' }) : Promise.reject(new Error(`${url} answered 404`));
      },
    };
    expect(await setSiteIcon(world, owner, { id: made.project.id, draw: true })).toEqual({ ok: true, icon: 'https://acme.mosetta.app/favicon.ico?i=bbbbbbbbbbbb' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, url: 'https://x.example/i.png' })).toEqual({ ok: true, icon: 'https://acme.mosetta.app/favicon.ico?i=aaaaaaaaaaaa' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, url: 'https://gone.example/i.png' }), 'a picture that cannot be had is the answer').toMatchObject({ ok: false, code: 'BAD_PICTURE' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, url: 'https://gone.example/i.png', draw: true }), 'unless a drawing was asked in its place').toMatchObject({ ok: true, icon: 'https://acme.mosetta.app/favicon.ico?i=bbbbbbbbbbbb' });
    drawable = false;
    expect(await setSiteIcon(world, owner, { id: made.project.id, draw: true })).toMatchObject({ ok: false, code: 'NOT_DRAWN' });
    expect(await setSiteIcon(world, owner, { id: made.project.id })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await setSiteIcon(world, owner, { id: made.project.id, remove: true })).toEqual({ ok: true, icon: null });
    expect(await setSiteIcon(world, mallory, { id: made.project.id, remove: true }), 'not theirs').toMatchObject({ ok: false, code: 'NO_SUCH_PROJECT' });
    expect(asked).toEqual([
      'draw', 'keep image/svg+xml', 'from https://x.example/i.png', 'keep image/png', 'from https://gone.example/i.png', 'from https://gone.example/i.png', 'draw', 'keep image/svg+xml',
      'draw', 'remove',
    ]);
  });

  it('kept in the site\'s own content, the site told its content changed; the cabinet\'s list shows each site\'s icon at the site\'s address', async () => {
    const { registry, objects, p } = await platform();
    await registry.setProjectLimit(owner, 2);
    const made = await registry.create({ subdomain: 'acme', owner, status: 'active' });
    if (!made.ok) throw new Error('not made');
    const prefix = made.project.storage.prefix;
    const icon = siteIconOver(p.contentOf(made.project), 'https://acme.mosetta.app', null);
    const address = await icon.keep(svgIcon(SVG));
    expect(address).toMatch(/^https:\/\/acme\.mosetta\.app\/favicon\.ico\?i=[0-9a-f]{12}$/);
    const tag = address.slice(-12);
    expect(JSON.parse(objects.get(`${prefix}icon.json`)!)).toEqual({ tag, type: 'image/svg+xml' });
    expect(JSON.parse(objects.get(`${prefix}icons/${tag}.json`)!)).toEqual({ type: 'image/svg+xml', svg: SVG });
    const generation = objects.get(`${prefix}generation.json`);
    expect(generation, 'the site\'s readers read anew').toBeDefined();
    expect(await icon.draw({ name: 'acme' }), 'no model here: nothing drawn').toBeNull();
    expect((await accountOf(p, owner)).projects.map((site) => site.icon)).toEqual([address]);
    await icon.remove();
    expect(objects.has(`${prefix}icon.json`)).toBe(false);
    expect(objects.get(`${prefix}generation.json`), 'told again').not.toBe(generation);
    expect((await accountOf(p, owner)).projects.map((site) => site.icon)).toEqual([null]);
  });

  it('one-off: the icons the registry kept as addresses are carried into each site\'s own content — once; a picture gone is named, the rest go on', async () => {
    const { registry, objects, p } = await platform();
    await registry.setProjectLimit(owner, 3);
    const sites = await Promise.all(['acme', 'shop', 'gone'].map(async (subdomain) => {
      const made = await registry.create({ subdomain, owner, status: 'active' });
      if (!made.ok) throw new Error('not made');
      return made.project;
    }));
    const rows = [...sites.map((site) => ({ id: site.id, icon: `https://cdn.example/icons/${site.subdomain}.png` })), { id: 'no-such-project', icon: 'https://cdn.example/x.png' }];
    const fetched = (url: string): Promise<TSiteIconPicture> => (url.includes('gone') ? Promise.reject(new Error(`${url} answered 404`)) : Promise.resolve({ type: 'image/png', base64: btoa(url) }));
    const carry = () => carryIcons(rows, (id) => registry.byId(id), (project) => siteIconOver(p.contentOf(project), `https://${project.subdomain}.mosetta.app`, null), fetched);
    expect(await carry()).toEqual({ carried: ['acme', 'shop'], kept: [], failed: [{ site: 'gone', message: 'https://cdn.example/icons/gone.png answered 404' }] });
    expect(JSON.parse(objects.get(`${sites[0].storage.prefix}icon.json`)!)).toMatchObject({ type: 'image/png' });
    expect(await carry(), 'again changes nothing').toMatchObject({ carried: [], kept: ['acme', 'shop'] });
    expect(Object.fromEntries((await accountOf(p, owner)).projects.map((site) => [site.subdomain, Boolean(site.icon)]))).toEqual({ acme: true, shop: true, gone: false });
  });
});
