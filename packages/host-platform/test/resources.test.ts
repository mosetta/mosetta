// A project's resources as the host still has a word in them: the person's own repositories to link
// (the platform's GitHub app is the host's) — the links themselves are the editor's memory module's
// (tests: editor/memory), a linked repository is read by the assistant a site takes (tests:
// assistant/assistantTools). Moving a site in links them.
import { describe, expect, it } from 'vitest';
import {
  REPOSITORIES_PATH,
  handleRepositories,
  needsEditors,
  onboardingOf,
  onboardingResources,
} from '../src/platform';
import type { IRepositoryReach } from '../src/platform';

const octocat = { id: 'u_octocat', via: 'github', login: 'Octocat' };
const mallory = { id: 'u_mallory', via: 'github', login: 'mallory' };
const AT = `https://acme.mosetta.app${REPOSITORIES_PATH}`;

describe('a project\'s resources', () => {
  it('the person\'s own repositories to link one of; where to connect GitHub and add one, back to this site only', async () => {
    const reach: IRepositoryReach = {
      mine: (person) => Promise.resolve(person.id === 'u_mallory' ? [{ fullName: 'mallory/blog', installationId: 9, private: true, defaultBranch: 'main', description: null }] : []),
      connect: (back) => `https://platform.mosetta.app/__mosetta__/github/connect?return=${encodeURIComponent(back)}`,
      add: (back) => `https://platform.mosetta.app/__mosetta__/github/add?return=${encodeURIComponent(back)}`,
    };
    const own = await handleRepositories(new Request(`${AT}?back=${encodeURIComponent('https://acme.mosetta.app/workbench?x=1')}`), mallory, reach);
    expect(await own.json()).toEqual({
      connected: true,
      repositories: [{ fullName: 'mallory/blog', installationId: 9, private: true }],
      connect: `https://platform.mosetta.app/__mosetta__/github/connect?return=${encodeURIComponent('https://acme.mosetta.app/workbench?x=1')}`,
      add: `https://platform.mosetta.app/__mosetta__/github/add?return=${encodeURIComponent('https://acme.mosetta.app/workbench?x=1')}`,
    });
    const elsewhere = await handleRepositories(new Request(`${AT}?back=${encodeURIComponent('https://evil.example/')}`), octocat, reach);
    expect(await elsewhere.json()).toMatchObject({ connected: false, repositories: [], connect: expect.stringContaining(encodeURIComponent('https://acme.mosetta.app/workbench')) as string });
    expect((await handleRepositories(new Request(AT), octocat, null)).status).toBe(501);
    expect((await handleRepositories(new Request(AT, { method: 'POST' }), octocat, reach)).status).toBe(405);
    expect(needsEditors(new Request(AT), () => false)).toBe(true);
  });

  it('moving a site in links its repository and its old address, as the person who started it', () => {
    const moving = onboardingOf({ from: 'acme.com', repository: { fullName: 'octocat/acme-site', installationId: 7 } }, 'Octocat', new Date('2026-11-05T10:00:00Z'));
    if (typeof moving === 'string') throw new Error(moving);
    expect(onboardingResources(moving, octocat, new Date('2026-11-05T10:00:00Z'))).toEqual([
      { id: 'github:octocat/acme-site', link: { kind: 'github', fullName: 'octocat/acme-site', installationId: 7 }, title: 'octocat/acme-site', addedBy: octocat, addedAt: '2026-11-05T10:00:00.000Z' },
      { id: 'web:https://acme.com/', link: { kind: 'web', url: 'https://acme.com/' }, title: 'acme.com', addedBy: octocat, addedAt: '2026-11-05T10:00:00.000Z' },
    ]);
    const bare = onboardingOf({ about: 'A shop' }, 'Octocat');
    if (typeof bare === 'string') throw new Error(bare);
    expect(onboardingResources(bare, octocat), 'nothing to link').toEqual([]);
  });
});
