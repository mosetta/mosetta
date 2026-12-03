// Real editor writes cross the source-qualified callback into the typed local Root actor.
// Raw custom repository/transport opt-in remains a negative guard, even with a real developer cookie.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';
import { editorId } from './harness/editorVersion.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'sawrite'); // build root (resolves @mosetta/server-action)
const FULL = '@fixture/sawrite@0.0.1/store/server';

describe('server-action write path (stage 3/4)', () => {
  let dev = null;
  let session = null;
  let contentRoot = '';
  let port = 0;

  beforeAll(async () => {
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-content-')); // writes land here (temp)
    // the project's database survives runs by design (.mosetta/database/ of the app) — a test starts clean
    fs.rmSync(path.join(root, '.mosetta', 'database'), { recursive: true, force: true });
    port = await freePort();
    // ONE port: dev boots a workerd that serves both rendering and the content
    // channel — no separate provider or manual spawn anymore
    dev = await startDev({ ...nodeBinding, root, port, contentRoot, typecheck: false });
    session = await devEditorSession(dev);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 1) providers descriptor: "writable" is no longer a flag — the editor looks for a
  // content provider with read-write intent (the put operation)
  it('providers descriptor: content is read-write over s3', async () => {
    const providers = await (await fetch(`${dev.origin}/__mosetta__/providers`)).json();
    const content = providers.find((p) => p.store === 'content');
    expect(content?.intent, 'dev declares a writable content provider').toBe('read-write');
    expect(content?.connector.transport, 'content travels over the S3 entry').toBe('s3');
  });

  // The actual editor source owns the positive typed mutation path.
  it('actual editor action E2E: isolate → typed Root command → source files on disk', async () => {
    const page = { id: 'home', pattern: '/', reference: editorId('component', 'page'), children: [] };
    const res = await session.fetch(`http://127.0.0.1:${port}/api/server-action/${editorId('server', 'content')}/createPage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'home', scopeId: 'common', page }),
    });
    const body = await res.json();
    expect(res.status, `createPage returns 200: ${JSON.stringify(body)}`).toBe(200);
    expect(body.ok, 'the actual editor reports a typed mutation success').toBe(true);
    expect(body.target).toMatchObject({ resourceId: expect.any(String), incarnation: expect.any(String), accessVersion: 1 });
    expect(typeof body.draftId, 'creation answers with the first draft id').toBe('string');

    const meta = path.join(contentRoot, 'pages', 'home', 'page.json');
    const written = path.join(contentRoot, 'pages', 'home', 'drafts', `${body.draftId}.json`);
    expect(fs.existsSync(meta), 'entity meta written (folder-per-entity layout)').toBe(true);
    expect(JSON.parse(fs.readFileSync(meta, 'utf8')), 'meta = empty publish history, drafts unrecorded').toEqual({ scopeId: 'common', accessVersion: 1, live: null, versions: {} });
    expect(fs.existsSync(written), 'the typed Root actor wrote the draft after the editor callback').toBe(true);
    const stored = JSON.parse(fs.readFileSync(written, 'utf8'));
    // the stamped working fields: the sequence, the birth time, and the two-word name a draft goes by
    expect(stored.title, 'a new draft is named with two words').toMatch(/^[a-z]+-[a-z]+$/);
    expect(stored, 'written content = the input page + the stamped working fields')
      .toEqual({ ...page, seq: 1, createdAt: stored.createdAt, title: stored.title });
  });

  it('a custom raw repository cannot acquire managed write authority by opting into a transport', async () => {
    const res = await session.fetch(`/api/server-action/${FULL}/savePage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rawProbe', page: { pattern: '/raw-probe', reference: '@fixture/sawrite@0.0.1/x/component', children: [] } }),
    });
    const refused = await res.json();
    expect(res.ok, 'the custom action reached the managed-write refusal').toBe(false);
    expect(refused).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
    expect(refused.error.message).toContain('Managed writes require a typed Root executor');
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'rawProbe'))).toBe(false);
  });

  // the project's secrets on dev: .mosetta/secrets.json, the narrowest scope naming a value, read anew on every ask
  it('a module asks the project\'s dev secrets by name: the narrowest scope wins, an edit is seen at once', async () => {
    const file = path.join(root, '.mosetta', 'secrets.json');
    const peek = async (name) => {
      const res = await session.fetch(`http://127.0.0.1:${port}/api/server-action/@fixture/sawrite@0.0.1/vault/server/peek`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      return res.status === 200 ? (await res.json()).value : `${res.status} ${(await res.json()).error?.message}`;
    };
    try {
      expect(await peek('D1_TOKEN'), 'no file: nothing set').toBeNull();
      fs.writeFileSync(file, JSON.stringify({ '/': { D1_TOKEN: 'wide', MAIL_FROM: 'hello@sa.test' }, '/@fixture/sawrite/vault': { D1_TOKEN: 'mine' }, '/@fixture/sawrite/store': { D1_TOKEN: 'another module' } }));
      expect(await peek('D1_TOKEN')).toBe('mine');
      expect(await peek('MAIL_FROM')).toBe('hello@sa.test');
      expect(await peek('NOTHING')).toBeNull();
      fs.writeFileSync(file, JSON.stringify({ '/@fixture/sawrite': { D1_TOKEN: 'edited' } }));
      expect(await peek('D1_TOKEN'), 'read anew').toBe('edited');
      expect(await peek('lower'), 'a name a secret may not have').toMatch(/^500 .*UPPER_SNAKE_CASE/);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  // the project's database on dev: a SQLite-backed Durable Object in .mosetta/database/, granted to the
  // action as a D1-shaped client — a table kept across calls, a batch that is all or nothing
  it('a module keeps a table in the project\'s database: counts across calls, a broken batch leaves nothing', async () => {
    const ledger = async (op, name) => {
      const res = await session.fetch(`http://127.0.0.1:${port}/api/server-action/@fixture/sawrite@0.0.1/ledger/server/ledger`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op, name }),
      });
      const body = await res.json();
      if (res.status !== 200) throw new Error(`${res.status} ${body.error?.message ?? JSON.stringify(body)}`);
      return body;
    };
    const first = await ledger('tally', 'visits');
    expect(first, 'the first tally: one row written, counted once').toMatchObject({ count: 1, changes: 1 });
    expect(first.rowsWritten, 'the write is counted').toBeGreaterThanOrEqual(1);
    expect((await ledger('tally', 'visits')).count, 'kept between calls').toBe(2);
    expect(await ledger('rows', 'visits'), 'first(column) and raw({ columnNames }) answer D1\'s way').toEqual({ n: 1, raw: [['name', 'count'], ['visits', 2]] });
    const broken = await ledger('rollback', 'twice');
    expect(broken.failed, 'the second row breaks the key').toBe(true);
    expect(broken.message).toMatch(/UNIQUE|constraint/i);
    expect((await ledger('rows', 'twice')).n, 'the first row went with it: the batch is one transaction').toBe(0);
    expect(fs.existsSync(path.join(root, '.mosetta', 'database')), 'the database lives in .mosetta/database/ of the app').toBe(true);
  });

  // 3) SECURITY: a module that did NOT opt into a transport is DENIED write access — the framework blesses none
  it('security: non-opted-in module is denied write, nothing lands on disk', async () => {
    const rogue = await session.fetch(`http://127.0.0.1:${port}/api/server-action/@fixture/sawrite@0.0.1/rogue/server/rogueWrite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'rogue' }),
    });
    expect(rogue.status, 'rogue action (no opt-in transport) is denied — no ambient write capability').not.toBe(200);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'rogue')), 'rogue wrote nothing to disk').toBe(false);
  });
});
