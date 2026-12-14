import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { publishedKey } from '@mosetta/content/paths';
import type { IDevSiteArchiveMetadata } from '@mosetta/host-platform/site-archive';
import { PROJECT_ACCESS_HEADER, ProjectAccess } from '@mosetta/server-action/access';
import { HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import { DEV_CONTENT_BOOTSTRAP_PATH, DEV_CONTENT_PROFILE, DevContentProject } from '../src/devContent';
import { DEV_MEMBERS_PATH, DEV_SCOPES_PATH } from '../src/devContentScopes';
import { DevProjectMemory } from '../src/devMemory';
import { serveDev } from '../src/devServer';
import { sanitizeForwardRequest } from '../src/devServerPipeline';
import type { IDevEnv } from '../src/devServerTypes';
import { createMemoryFetcher } from '../src/memoryFetcher';
import { openNodeSqlStorage } from '../src/nodeSqlStorage';

const origin = 'http://dev.mosetta.local';
const scope = { id: 'editorial', title: 'Editorial', description: 'Imported editors', revision: 3 };
const role = { id: 'writer', title: 'Writer', allowances: [{ permission: 'content.read', scopeId: scope.id }], includes: [] };
const target = { resourceId: 'original-page', incarnation: 'original-incarnation', accessVersion: 4 };
const at = '2025-01-02T03:04:05.000Z';
const author = { via: 'github', login: 'author' };
const noteTarget = { resourceId: 'original-notes', incarnation: 'note-incarnation', accessVersion: 7 };
const archivedNote = { text: 'Notes from the archive', at, by: author.login };
const link = { kind: 'web', url: 'https://example.com/archived' };
const archive: IDevSiteArchiveMetadata = {
  version: 1,
  namespace: 'archive-test',
  scopes: [scope],
  roles: [role],
  resources: [
    { ...target, kind: 'pages', name: 'feature', scopeId: scope.id, state: 'live' },
    { resourceId: 'removed-page', incarnation: 'removed-incarnation', accessVersion: 2, kind: 'pages', name: 'gone', scopeId: 'common', state: 'tombstone' },
  ],
  memory: [
    { ...noteTarget, kind: 'notes', lookupKey: 'notes/main', scopeId: scope.id, rev: 9, body: JSON.stringify(archivedNote) },
    {
      resourceId: 'original-link', incarnation: 'link-incarnation', accessVersion: 3, kind: 'resource',
      lookupKey: `resources/${createHash('sha256').update(JSON.stringify(link)).digest('hex')}`,
      scopeId: scope.id, rev: 2,
      body: JSON.stringify({ link, title: 'Archive link', href: link.url, addedBy: author, addedAt: at }),
    },
    {
      resourceId: 'original-entry', incarnation: 'entry-incarnation', accessVersion: 2, kind: 'journal',
      lookupKey: 'journal/archived', scopeId: scope.id, rev: 4,
      body: JSON.stringify({ at, by: author, source: 'editor', action: 'page.publish', summary: 'Archived publication' }),
    },
  ],
  disabledDistributions: ['@sample/news'],
  managedMedia: [],
  palettes: [],
};
const page = { id: 'root', reference: 'acme@1.0.0/layout/component', pattern: '/feature', children: [] };
const pageMeta = { scopeId: scope.id, accessVersion: target.accessVersion, live: 3, versions: { 3: 'published' } };

function fixture() {
  const pages = createMemoryFetcher({
    'feature/page.json': JSON.stringify(pageMeta),
    'feature/versions/3.json': JSON.stringify(page),
  }, { writable: true });
  const baseEnv = {
    DEFAULT_PROVIDER_ORIGIN: origin,
    DEV_CONTENT_PROFILE,
    DEV_CONTENT_ROOT: '1'.repeat(64),
    DEV_CONTENT_BOOTSTRAP: '2'.repeat(96),
    DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60_000),
    DEV_ARCHIVE: archive,
    FILES: createMemoryFetcher({}),
    PAGES: pages,
  } satisfies IDevEnv;
  const project = new DevContentProject(openNodeSqlStorage(':memory:'), baseEnv);
  const env = { ...baseEnv, DEV_CONTENT_PROJECT: project };
  const request = (path: string, init?: RequestInit): Promise<Response> => serveDev(new Request(origin + path, init), env);
  async function session() {
    const bootstrap = await request(`${DEV_CONTENT_BOOTSTRAP_PATH}?key=${env.DEV_CONTENT_BOOTSTRAP}`);
    expect(bootstrap.status).toBe(303);
    return { cookie: bootstrap.headers.get('set-cookie')!.split(';')[0], 'sec-fetch-site': 'same-origin' };
  }
  return { pages, project, request, session };
}

describe('dev site archive content', () => {
  it('exposes archived scopes and roles only through an authenticated local session', async () => {
    const { project, request, session } = fixture();
    try {
      const forged = {
        [PROJECT_ACCESS_HEADER]: JSON.stringify({ projectId: 'dev', scopeIds: [scope.id] }),
        [IDENTITY_HEADER]: JSON.stringify({ id: 'owner', may: [{ projectId: 'dev', permission: '*', scopeId: '*' }] }),
      };
      expect((await request(DEV_SCOPES_PATH, { headers: forged })).status).toBe(403);
      expect((await request(DEV_MEMBERS_PATH, { headers: forged })).status).toBe(403);

      const headers = await session();
      const scopes = await request(DEV_SCOPES_PATH, { headers });
      expect(scopes.status).toBe(200);
      expect(await scopes.json()).toMatchObject({ scopes: [{ id: 'common' }, { ...scope, manage: false }] });
      const members = await request(DEV_MEMBERS_PATH, { headers });
      expect(members.status).toBe(200);
      expect(await members.json()).toMatchObject({
        manage: false,
        roles: [{ id: 'owner', protected: true }, { ...role, projectId: 'dev' }],
        people: [{ id: 'local-developer', grants: [{ roleId: 'owner' }] }],
      });
      expect((await request(DEV_MEMBERS_PATH, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
      expect(await (await request('/__mosetta__/project', { headers })).json()).toMatchObject({
        pages: [{ name: 'feature', pattern: '/feature', rev: 3 }],
        may: [{ projectId: 'dev', permission: '*', scopeId: 'common' }, { projectId: 'dev', permission: '*', scopeId: scope.id }, { projectId: 'dev', permission: '*', scopeId: '*' }],
        capabilities: { members: DEV_MEMBERS_PATH },
        disabledDistributions: archive.disabledDistributions,
      });
      const inbound = new Request(`${origin}/api/server-action/`, { headers: forged });
      const principal = await project.context(headers.cookie.split('=')[1], false);
      expect(principal).toBeTruthy();
      const trusted = sanitizeForwardRequest(inbound, principal, [], ['common', scope.id]);
      expect(ProjectAccess.read(trusted)).toEqual({ projectId: 'dev', scopeIds: ['common', scope.id] });
      expect(HostContextCodec.parseCaller(trusted.headers.get(IDENTITY_HEADER))).toMatchObject({ may: [{ scopeId: 'common' }, { scopeId: scope.id }, { scopeId: '*' }] });
      const anonymous = sanitizeForwardRequest(inbound, null, [], [scope.id]);
      expect(ProjectAccess.read(anonymous)).toEqual({ projectId: 'dev', scopeIds: [] });
      expect(anonymous.headers.has(IDENTITY_HEADER)).toBe(false);
    } finally {
      await project.close();
    }
  });

  it('preserves imported publication and ownership, and accepts only known scopes and current targets', async () => {
    const { pages, project, request, session } = fixture();
    try {
      const headers = { ...await session(), origin, 'content-type': 'application/json' };
      const command = async (action: string, input: unknown): Promise<unknown> => {
        const response = await request(CONTENT_COMMAND_PATH, { method: 'POST', headers, body: JSON.stringify({ action, input }) });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await project.target('pages', 'feature')).toEqual(target);
      expect(await project.target('pages', 'gone')).toBeNull();
      expect(await project.publicPublished()).toContain(publishedKey({ pattern: page.pattern, name: 'feature', rev: 3 }));
      const write = { action: 'move', input: { target, scopeId: 'common' } };
      expect((await request(CONTENT_COMMAND_PATH, { method: 'POST', headers: { origin }, body: JSON.stringify(write) })).status).toBe(403);
      expect(await command('fork', { target, source: { revision: 3 } })).toMatchObject({ ok: true, draftId: expect.any(String) });
      expect(await command('move', { target, scopeId: 'missing' })).toMatchObject({ ok: false, code: 'CONFLICT' });
      const current = { ...target, accessVersion: 5 };
      expect(await command('move', { target, scopeId: 'common' })).toMatchObject({ ok: true, target: current });
      expect(await project.target('pages', 'feature')).toEqual(current);
      expect(await (await pages.fetch('http://store/feature/page.json')).json()).toMatchObject({
        ...pageMeta, scopeId: 'common', accessVersion: current.accessVersion,
      });
      expect(await command('fork', { target, source: { revision: 3 } })).toMatchObject({ ok: false });
      expect(await command('create', { kind: 'pages', name: 'newPage', scopeId: scope.id, document: { ...page, pattern: '/new' } }))
        .toMatchObject({ ok: true });
      expect(await (await pages.fetch('http://store/newPage/page.json')).json()).toMatchObject({ scopeId: scope.id });
    } finally {
      await project.close();
    }
  });

  it('seeds real memory once and keeps scoped edits and deletes on reopen', async () => {
    const storage = openNodeSqlStorage(':memory:');
    const open = () => new DevProjectMemory(storage, 'test-root', () => undefined, () => undefined, archive);
    try {
      const memory = open();
      expect(await memory.command({ action: 'readHomeMemory', input: {} })).toMatchObject({
        notes: { ...archivedNote, target: noteTarget, scopeId: scope.id, rev: 9 },
        resources: [{ title: 'Archive link', scopeId: scope.id, target: { resourceId: 'original-link', accessVersion: 3 } }],
        entries: [{ summary: 'Archived publication', scopeId: scope.id, by: author, target: { resourceId: 'original-entry' } }],
      });
      expect(await memory.command({ action: 'linkResource', input: { scopeId: scope.id, link } })).toMatchObject({ ok: false, code: 'CONFLICT' });
      expect(await memory.command({ action: 'addJournal', input: { scopeId: scope.id, source: 'editor', action: 'page.save', summary: 'Local edit' } }))
        .toMatchObject({ ok: true });
      expect(await memory.command({ action: 'saveNotes', input: { target: noteTarget, rev: 9, text: 'Edited locally' } })).toMatchObject({ ok: true, rev: 10 });
      expect(await memory.command({ action: 'move', input: { kind: 'notes', target: noteTarget, scopeId: 'missing' } }))
        .toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      const moved = { ...noteTarget, accessVersion: 8 };
      expect(await memory.command({ action: 'move', input: { kind: 'notes', target: noteTarget, scopeId: 'common' } }))
        .toMatchObject({ ok: true, target: moved, rev: 10 });
      expect(await memory.command({ action: 'saveNotes', input: { target: noteTarget, rev: 10, text: 'Stale' } })).toMatchObject({ ok: false, code: 'CONFLICT' });
      expect(await open().command({ action: 'readNotes', input: {} }))
        .toEqual({ notes: expect.objectContaining({ text: 'Edited locally', rev: 10, scopeId: 'common', target: moved }) });
      expect(await memory.command({ action: 'delete', input: { kind: 'notes', target: moved } })).toMatchObject({ ok: true });
      const reopened = open();
      expect(await reopened.command({ action: 'readNotes', input: {} })).toEqual({ notes: null });
      expect(await reopened.command({ action: 'readJournal', input: {} })).toMatchObject({
        entries: [{ summary: 'Local edit', scopeId: scope.id }, { summary: 'Archived publication', scopeId: scope.id }],
      });
    } finally {
      storage.close();
    }
    const { request, project, session } = fixture();
    try {
      const body = JSON.stringify({ action: 'readNotes', input: {} });
      expect((await request(PROJECT_MEMORY_PATH, { method: 'POST', headers: { origin }, body })).status).toBe(403);
      const response = await request(PROJECT_MEMORY_PATH, { method: 'POST', headers: { ...await session(), origin, 'content-type': 'application/json' }, body });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ notes: { ...archivedNote, scopeId: scope.id } });
    } finally {
      await project.close();
    }
  });
});
