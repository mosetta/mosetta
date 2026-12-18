import { describe, expect, it } from 'vitest';
import { gzip, writeTar } from '@mosetta/tar';
import type { INotes } from '@mosetta/host-platform/notes';
import {
  CODE_TOOL_NAMES,
  McpCodeToolset,
  McpNotesToolset,
  McpTextEditor,
  McpToolError,
} from '../src/mcp';
import type { ICodeReach, IMcpTool } from '../src/mcp';

const ALICE = { id: 'u_alice', via: 'github', login: 'alice' };

describe('McpTextEditor', () => {
  it('numbers line ranges, trims trailing newline, clamps bounds, and pads line numbers', () => {
    expect(McpTextEditor.numbered('a\nb\nc\nd\n', 2, 2)).toEqual({
      text: '2\tb\n3\tc',
      from: 2,
      to: 3,
      total: 4,
    });
    expect(McpTextEditor.numbered('only', -5, 10)).toEqual({ text: '1\tonly', from: 1, to: 1, total: 1 });
    const twelve = Array.from({ length: 12 }, (_, index) => `line-${index + 1}`).join('\n');
    expect(McpTextEditor.numbered(twelve, 9, 4).text.split('\n')[0]).toBe(' 9\tline-9');
  });

  it('applies sequential exact-text edits and validates every failure mode', () => {
    const files = { 'a.ts': 'const a = 1;\nconst b = 1;\n', 'b.ts': 'hello' };
    const edited = McpTextEditor.applyTextEdits(files, [
      { path: 'a.ts', old: 'const a = 1;', new: 'const a = 2;' },
      { path: 'a.ts', old: 'const a = 2;', new: 'const a = "$&";' },
    ]);
    expect(edited['a.ts']).toBe('const a = "$&";\nconst b = 1;\n');
    expect(McpTextEditor.applyTextEdits(files, [{ path: 'a.ts', old: '1', new: '9', all: true }])['a.ts'])
      .toBe('const a = 9;\nconst b = 9;\n');

    expect(() => McpTextEditor.applyTextEdits(files, [{ path: 'missing.ts', old: 'a', new: 'b' }]))
      .toThrow(/no such file/);
    expect(() => McpTextEditor.applyTextEdits(files, [{ path: 'b.ts', old: '', new: 'b' }]))
      .toThrow(/never empty/);
    expect(() => McpTextEditor.applyTextEdits(files, [{ path: 'b.ts', old: 'hello', new: 'hello' }]))
      .toThrow(/the same/);
    expect(() => McpTextEditor.applyTextEdits(files, [{ path: 'b.ts', old: 'world', new: 'x' }]))
      .toThrow(/not in the file/);
    expect(() => McpTextEditor.applyTextEdits(files, [{ path: 'a.ts', old: '1', new: '2' }]))
      .toThrow(/occurs 2 times/);
  });

  it('searches files with path filter, ignoreCase, truncation, and regex validation', () => {
    const longLine = `hit ${'x'.repeat(260)}`;
    const files = {
      'tiles/a/index.ts': 'export const A = 1;\n',
      'tiles/b/index.ts': `${longLine}\n`,
      'package.json': '{"a": 1}',
    };
    expect(McpTextEditor.searchFiles(files, 'const a', { ignoreCase: true, path: 'tiles/' }).matches)
      .toEqual(['tiles/a/index.ts:1: export const A = 1;']);
    const truncated = McpTextEditor.searchFiles(files, 'hit');
    expect(truncated.matches[0]).toMatch(/…$/);

    const many = { 'x.ts': Array.from({ length: 103 }, () => 'match').join('\n') };
    expect(McpTextEditor.searchFiles(many, 'match')).toMatchObject({ more: 3 });
    expect(() => McpTextEditor.searchFiles(files, '[unclosed')).toThrow(McpToolError);
  });

  it('unpacks gzipped npm tarballs and strips the leading package/ prefix', async () => {
    const tar = await gzip(writeTar([
      { name: 'package/README.md', data: new TextEncoder().encode('# Hi') },
      { name: 'package/src/index.ts', data: new TextEncoder().encode('export {};') },
    ]));
    const unpacked = await McpTextEditor.packageFiles(tar);
    expect([...unpacked.keys()].sort()).toEqual(['README.md', 'src/index.ts']);
    expect(new TextDecoder().decode(unpacked.get('README.md'))).toBe('# Hi');
  });
});

describe('McpNotesToolset', () => {
  const held: INotes = { text: '# Site\nTone: calm.\nColor: calm blue.', rev: 3, at: null, by: null };

  it('applies exact edits, appends on non-empty and empty notes, and replaces full text with rev guard', () => {
    expect(McpNotesToolset.editedNotes(held, {
      edits: [{ old: 'calm blue', new: 'navy' }],
      append: '- Added rule',
    })).toBe('# Site\nTone: calm.\nColor: navy.\n- Added rule');

    expect(McpNotesToolset.editedNotes({ ...held, text: '   ' }, { append: 'First note' })).toBe('First note');
    expect(McpNotesToolset.editedNotes(held, { text: 'Fresh start', rev: 3 })).toBe('Fresh start');
    expect(McpNotesToolset.editedNotes(held, { text: 'No rev needed when omitted' })).toBe('No rev needed when omitted');
  });

  it('rejects malformed, conflicting, missing, and ambiguous notes edits', () => {
    expect(() => McpNotesToolset.editedNotes(held, {})).toThrow(/give edits, append or text/);
    expect(() => McpNotesToolset.editedNotes(held, { text: 'x', append: 'y' })).toThrow(/alone/);
    expect(() => McpNotesToolset.editedNotes(held, { text: 'x', rev: 2 })).toThrow(/changed since rev 2/);
    expect(() => McpNotesToolset.editedNotes(held, { edits: [{ old: '', new: 'x' }] })).toThrow(/old and new words/);
    expect(() => McpNotesToolset.editedNotes(held, { edits: [{ old: 'absent', new: 'x' }] })).toThrow(/not in the notes/);
    expect(() => McpNotesToolset.editedNotes(held, { edits: [{ old: 'calm', new: 'x' }] })).toThrow(/more than once/);
  });
});

describe('McpCodeToolset', () => {
  async function createHarness(options: {
    snapshot?: number | null;
    files?: Record<string, string>;
    checkStatus?: number;
    releaseStatus?: number;
    draftResponse?: { status: number; body: Record<string, unknown> };
    actionResponse?: Response;
  } = {}) {
    const state = {
      snapshot: options.snapshot === undefined ? 2 : options.snapshot,
      files: options.files ?? {
        'package.json': '{"version":"0.1.0","dependencies":{"@mosetta/react":"1.2.0"}}\n',
        'tiles/hero/hero.component.tsx': 'export const title = "Hello";\nexport const sub = "World";\n',
      },
    };
    const tarball = await gzip(writeTar([
      { name: 'package/AUTHORING.md', data: new TextEncoder().encode('# Authoring\nLine 2\n') },
    ]));
    const reach: ICodeReach = {
      projectsDomain: 'mosetta.app',
      sitesOf: () => Promise.resolve([{
        project: {
          id: 'p1',
          namespace: 'acme-brand',
          subdomain: 'acme',
          status: 'active',
          mode: 'shared',
          storage: { bucket: null, prefix: 'acme/' },
          createdAt: '2026-01-01T00:00:00Z',
        },
        grants: [{ roleId: 'owner' }],
      }]),
      registry: 'https://registry.test/',
      fetch: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://registry.test/@mosetta%2freact/1.2.0') {
          return Promise.resolve(Response.json({ dist: { tarball: 'https://registry.test/react.tgz' } }));
        }
        if (url === 'https://registry.test/zod') {
          return Promise.resolve(Response.json({ 'dist-tags': { latest: '3.24.0' } }));
        }
        if (url === 'https://registry.test/zod/3.24.0') {
          return Promise.resolve(Response.json({ dist: { tarball: 'https://registry.test/zod.tgz' } }));
        }
        if (url.endsWith('.tgz')) {
          return Promise.resolve(new Response(tarball));
        }
        return Promise.resolve(new Response('not found', { status: 404 }));
      },
      api: async (request) => {
        const what = new URL(request.url).pathname.split('/').pop();
        if (what === 'sources' && request.method === 'GET') return Response.json(state);
        if (what === 'sources') {
          const body = await request.json() as { base: number | null; write: Record<string, string>; remove: string[] };
          const next = { ...state.files, ...body.write };
          for (const path of body.remove) delete next[path];
          state.snapshot = (state.snapshot ?? 0) + 1;
          state.files = next;
          return Response.json({ snapshot: state.snapshot, base: body.base });
        }
        if (what === 'check') {
          return options.checkStatus === 422
            ? Response.json({ ok: false, stage: 'typecheck', output: 'TS error', times: { install: 1 } }, { status: 422 })
            : Response.json({ ok: true, times: { build: 2 } });
        }
        if (what === 'release') {
          return options.releaseStatus === 422
            ? Response.json({ ok: false, stage: 'build', output: 'build error', times: {} }, { status: 422 })
            : Response.json({ ok: true, version: '0.1.1', snapshot: state.snapshot, release: { fresh: ['acme-brand@0.1.1'] } });
        }
        if (what === 'draft') {
          const draftRes = options.draftResponse ?? {
            status: 200,
            body: { ok: true, draft: { id: 'agent-1', channel: 'agent', revision: 1, version: '0.1.1', blocks: ['hero'] } },
          };
          return Response.json(draftRes.body, { status: draftRes.status });
        }
        return Response.json({ error: { code: 'UNKNOWN', message: 'nope' } }, { status: 404 });
      },
      site: () => Promise.resolve(options.actionResponse ?? Response.json({ done: true })),
    };

    const tools = new McpCodeToolset(reach, ALICE).tools();
    const byName = (name: string): IMcpTool => tools.find((tool) => tool.name === name)!;
    return { tools, byName, state, reach };
  }

  it('exposes the exact CODE_TOOL_NAMES set and handles read/search/edit without an installed builder', async () => {
    const { tools, byName } = await createHarness();
    expect(new Set(tools.map((tool) => tool.name))).toEqual(CODE_TOOL_NAMES);

    const search = await byName('search_code').call({ site: 'acme', pattern: 'hello', ignoreCase: true }) as { matches: string[] };
    expect(search.matches).toEqual(['tiles/hero/hero.component.tsx:1: export const title = "Hello";']);
    await expect(byName('search_code').call({ site: 'acme', pattern: '' })).rejects.toThrow(/pattern:/);

    await expect(byName('edit_code').call({
      site: 'acme',
      base: 2,
      edits: [{ path: 'tiles/hero/hero.component.tsx', old: 'Hello', new: 'Hi' }],
      write: { 'tiles/hero/hero.component.tsx': 'whole' },
    })).rejects.toThrow(/both written whole and edited/);

    await expect(byName('edit_code').call({ site: 'acme', base: 'bad' })).rejects.toThrow(/base:/);

    for (const name of ['check_code', 'build_draft', 'release_code']) {
      expect(tools.some((tool) => tool.name === name)).toBe(false);
    }
  });

  it('handles new palette note, registry latest, and plain-text action replies', async () => {
    const { byName } = await createHarness({
      snapshot: null,
      files: { 'package.json': '{}' },
      checkStatus: 422,
      releaseStatus: 422,
      draftResponse: { status: 200, body: { ok: false, refused: 'empty' } },
      actionResponse: new Response('plain-response', { status: 201 }),
    });

    const list = await byName('read_code').call({ site: 'acme' }) as { snapshot: null; note: string };
    expect(list.snapshot).toBeNull();
    expect(list.note).toContain('base null');

    const latestPkg = await byName('read_package').call({ package: 'zod', path: 'AUTHORING.md' }) as { version: string; text: string };
    expect(latestPkg.version).toBe('3.24.0');
    expect(latestPkg.text).toContain('# Authoring');
    await expect(byName('read_package').call({ package: 'missing-pkg' })).rejects.toThrow(/not in the registry/);

    await expect(byName('call_action').call({ site: 'acme', tile: 'hero', action: 'run' })).rejects.toThrow(/names no version/);
    const actionRes = await byName('call_action').call({ site: 'acme', tile: 'hero', action: 'run', version: '1.0.0' });
    expect(actionRes).toEqual({
      status: 201,
      tile: 'acme-brand@1.0.0/hero/server',
      answer: 'plain-response',
    });
    await expect(byName('call_action').call({ site: 'acme', tile: 'hero', action: '123bad' })).rejects.toThrow(/action:/);
    await expect(byName('call_action').call({ site: 'acme', tile: 'hero', action: 'run', version: 'latest' })).rejects.toThrow(/version:/);
  });

  it('falls back to registry latest in read_package when site palette sources return FORBIDDEN', async () => {
    const { reach } = await createHarness({ snapshot: null, files: {} });
    const forbiddenReach: ICodeReach = {
      ...reach,
      api: () => Promise.resolve(Response.json({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, { status: 403 })),
    };
    const tools = new McpCodeToolset(forbiddenReach, ALICE).tools();
    const readPackage = tools.find((tool) => tool.name === 'read_package')!;
    const pkg = await readPackage.call({ package: 'zod', site: 'acme', path: 'AUTHORING.md' }) as { version: string; text: string };
    expect(pkg.version).toBe('3.24.0');
    expect(pkg.text).toContain('# Authoring');
  });
});
