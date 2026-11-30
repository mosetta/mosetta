// The code tools an assistant writes a site's own blocks with: files read by numbered line ranges
// and searched, changed by exact text in one snapshot over the one read (all or nothing), checked
// and released through the API's palette routes, packages read from the registry at the version the
// palette names, and a server action called on the site — every call as the person.
import { describe, expect, it } from 'vitest';
import { CODE_TOOL_NAMES, McpCodeToolset, McpTextEditor, McpToolError } from '../../mcp/src/mcp';
import type { ICodeReach, IMcpTool } from '../../mcp/src/mcp';
import { gzip, writeTar } from '../../tar/src/tar.mjs';

const CARD = 'export const card = \'card\';\nexport const title = \'Title\';\nexport const body = \'card body\';\n';

describe('the pieces', () => {
  it('the code tools are the ones named so — a message that uses one may take more steps', () => {
    const unused = () => Promise.reject(new Error('unused'));
    const names = new McpCodeToolset({ projectsDomain: 'x.app', sitesOf: () => Promise.resolve([]), api: unused, site: unused, registry: 'https://registry.example' }, { id: 'u_alice', via: 'github', login: 'alice' }).tools().map((t) => t.name);
    expect(new Set(names)).toEqual(CODE_TOOL_NAMES);
  });

  it('lines numbered from a line, as many as asked, the total said', () => {
    expect(McpTextEditor.numbered('a\nb\nc\nd\n', 2, 2)).toEqual({ text: '2\tb\n3\tc', from: 2, to: 3, total: 4 });
    expect(McpTextEditor.numbered('one', 1, 400)).toEqual({ text: '1\tone', from: 1, to: 1, total: 1 });
    expect(McpTextEditor.numbered(Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n'), 9, 400).text.split('\n')[0], 'padded to the widest number').toBe(' 9\tl9');
  });

  it('edits by exact text: found once or refused, in order, over what the edits before left', () => {
    const files = { 'a.ts': CARD, 'b.ts': 'x' };
    expect(McpTextEditor.applyTextEdits(files, [
      { path: 'a.ts', old: '\'Title\'', new: '\'Heading\'' },
      { path: 'a.ts', old: '\'Heading\'', new: '\'Heading 2\'' },
    ])).toEqual({ 'a.ts': CARD.replace('\'Title\'', '\'Heading 2\'') });
    expect(McpTextEditor.applyTextEdits(files, [{ path: 'a.ts', old: 'card', new: 'tile', all: true }])['a.ts']).toBe(CARD.replaceAll('card', 'tile'));
    expect(McpTextEditor.applyTextEdits(files, [{ path: 'a.ts', old: '\'Title\'', new: '$& and $1' }])['a.ts'], 'the new text taken literally').toContain('$& and $1');
    const refused = (edit: object, message: string) => expect(() => McpTextEditor.applyTextEdits(files, [edit as never])).toThrow(message);
    refused({ path: 'a.ts', old: 'card', new: 'tile' }, 'occurs 3 times');
    refused({ path: 'a.ts', old: 'nowhere', new: 'x' }, 'not in the file');
    refused({ path: 'c.ts', old: 'x', new: 'y' }, 'no such file');
    refused({ path: 'b.ts', old: '', new: 'y' }, 'never empty');
    refused({ path: 'b.ts', old: 'x', new: 'x' }, 'the same');
  });

  it('a search names file and line, under a folder, at most a hundred', () => {
    const files = { 'tiles/a/a.tsx': 'const A = 1;\nconst b = 2;', 'tiles/b/b.tsx': 'const A = 3;', 'package.json': '{"A": 1}' };
    expect(McpTextEditor.searchFiles(files, 'const A').matches).toEqual(['tiles/a/a.tsx:1: const A = 1;', 'tiles/b/b.tsx:1: const A = 3;']);
    expect(McpTextEditor.searchFiles(files, 'const a', { ignoreCase: true, path: 'tiles/b/' }).matches).toEqual(['tiles/b/b.tsx:1: const A = 3;']);
    expect(McpTextEditor.searchFiles({ 'x.txt': Array.from({ length: 105 }, () => 'hit').join('\n') }, 'hit')).toMatchObject({ more: 5 });
    expect(() => McpTextEditor.searchFiles(files, '(')).toThrow(McpToolError);
  });
});

describe('the tools', () => {
  async function tools(start: { snapshot: number | null; files: Record<string, string> } = { snapshot: 3, files: { 'package.json': '{"version":"0.0.4","dependencies":{"@mosetta/react":"0.0.11"}}\n', 'tiles/card/card.component.tsx': CARD } }) {
    const state = { ...start };
    const calls: { url: string; method: string; body: unknown; authorization: string | null }[] = [];
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const tarball = await gzip(writeTar([{ name: 'package/AUTHORING.md', data: new TextEncoder().encode('# Writing tiles\nline 2\n') }, { name: 'package/package.json', data: new TextEncoder().encode('{}') }]));
    const registry: string[] = [];
    const reach: ICodeReach = {
      projectsDomain: 'mosetta.app',
      sitesOf: () => Promise.resolve([{ project: { subdomain: 'acme', namespace: 'acme-shop' }, role: 'owner' } as never]),
      registry: 'https://registry.example',
      fetch: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        registry.push(url);
        if (url.endsWith('/@mosetta%2freact/0.0.11')) return Promise.resolve(json(200, { dist: { tarball: 'https://registry.example/react-0.0.11.tgz' } }));
        if (url.endsWith('react-0.0.11.tgz')) return Promise.resolve(new Response(tarball));
        return Promise.resolve(new Response('nope', { status: 404 }));
      },
      api: async (request) => {
        const body = request.method === 'GET' ? undefined : await request.json();
        calls.push({ url: new URL(request.url).pathname, method: request.method, body, authorization: request.headers.get('authorization') });
        const what = new URL(request.url).pathname.split('/').pop();
        if (what === 'sources' && request.method === 'GET') return json(200, state);
        if (what === 'sources') {
          const { base, write, remove } = body as { base: number | null; write: Record<string, string>; remove: string[] };
          if (base !== state.snapshot) return json(409, { error: { code: 'BASE_MOVED', message: 'moved' } });
          const files = { ...state.files, ...write };
          for (const path of remove) delete files[path];
          Object.assign(state, { snapshot: (state.snapshot ?? 0) + 1, files });
          return json(200, { snapshot: state.snapshot, base });
        }
        if (what === 'check') return json(422, { ok: false, refused: 'stopped', stage: 'typecheck', output: 'tiles/card/card.component.tsx(1,1): error TS2322', times: { install: 1 } });
        if (what === 'release') return json(200, { ok: true, version: '0.0.5', snapshot: 5, release: { fresh: ['acme-shop@0.0.5'] } });
        if (what === 'draft') return json(200, { ok: true, draft: { id: 'agent-octo-v1', channel: 'agent-octo', revision: 1, version: '0.0.5', blocks: ['card'] }, evicted: ['pr-2-v1'], version: '0.0.5', snapshot: 5, look: 'https://acme.mosetta.app/?previewOverride=acme-shop%3Aagent-octo-v1&previewOverrideGrant=g' });
        return json(404, { error: { code: 'NOT_HERE' } });
      },
      site: async (request) => {
        calls.push({ url: request.url, method: request.method, body: await request.json(), authorization: null });
        return json(200, { ok: true, answer: 42 });
      },
    };
    const all = new McpCodeToolset(reach, { id: 'u_alice', via: 'github', login: 'alice' }).tools();
    const tool = (name: string): IMcpTool => all.find((t) => t.name === name)!;
    return { tool, calls, state, registry };
  }

  it('reads the list, then files by ranges, numbered', async () => {
    const { tool } = await tools();
    expect(await tool('read_code').call({ site: 'acme' })).toEqual({
      snapshot: 3,
      files: [{ path: 'package.json', bytes: 63, lines: 1 }, { path: 'tiles/card/card.component.tsx', bytes: CARD.length, lines: 3 }],
    });
    expect(await tool('read_code').call({ site: 'acme', files: [{ path: 'tiles/card/card.component.tsx', from: 2, lines: 1 }, { path: 'nope.ts' }] })).toEqual({
      snapshot: 3,
      files: [{ path: 'tiles/card/card.component.tsx', from: 2, to: 2, total: 3, text: '2\texport const title = \'Title\';' }, { path: 'nope.ts', missing: true }],
    });
    await expect(tool('read_code').call({ site: 'other' })).rejects.toThrow('has no site other');
  });

  it('edits in one snapshot over the one read — refused when the sources moved, or when an edit misses', async () => {
    const { tool, calls, state } = await tools();
    const done = await tool('edit_code').call({
      site: 'acme',
      base: 3,
      edits: [{ path: 'tiles/card/card.component.tsx', old: '\'Title\'', new: '\'Heading\'' }],
      write: { 'tiles/card/cardCommon.ts': 'export {};\n' },
      remove: ['package.json'],
    });
    expect(done).toEqual({ snapshot: 4, base: 3, changed: ['tiles/card/card.component.tsx', 'tiles/card/cardCommon.ts'], removed: ['package.json'] });
    expect(state.files['tiles/card/card.component.tsx']).toContain('\'Heading\'');
    expect(calls.at(-1)).toMatchObject({ url: '/v1/palettes/acme-shop/sources', method: 'POST' });
    await expect(tool('edit_code').call({ site: 'acme', base: 3, write: { 'a.ts': 'x' } })).rejects.toThrow('the sources are at 4, not 3');
    await expect(tool('edit_code').call({ site: 'acme', base: 4, edits: [{ path: 'tiles/card/card.component.tsx', old: 'missing', new: 'x' }] })).rejects.toThrow('not in the file');
    await expect(tool('edit_code').call({ site: 'acme', base: 4 })).rejects.toThrow('nothing to change');
    expect(state.snapshot, 'the refused edits wrote nothing').toBe(4);
  });

  it('a check that stops is an answer to read; a release names the version', async () => {
    const { tool, calls } = await tools();
    expect(await tool('check_code').call({ site: 'acme' })).toEqual({ ok: false, stage: 'typecheck', output: 'tiles/card/card.component.tsx(1,1): error TS2322', times: { install: 1 } });
    expect(await tool('release_code').call({ site: 'acme' })).toEqual({ ok: true, version: '0.0.5', snapshot: 5, released: ['acme-shop@0.0.5'] });
    // a draft: nothing released, a look at any page with its blocks
    expect(await tool('build_draft').call({ site: 'acme', note: '  green title  ' })).toEqual({
      ok: true, draft: 'agent-octo-v1', channel: 'agent-octo', revision: 1, version: '0.0.5', blocks: ['card'], override: 'acme-shop:agent-octo-v1', look: 'https://acme.mosetta.app/?previewOverride=acme-shop%3Aagent-octo-v1&previewOverrideGrant=g', evicted: ['pr-2-v1'],
    });
    expect(calls.at(-1)).toMatchObject({ url: '/v1/palettes/acme-shop/draft', body: { note: 'green title' } });
  });

  it('reads a package at the version the palette names — its files, then one, numbered', async () => {
    const { tool, registry } = await tools();
    expect(await tool('read_package').call({ package: '@mosetta/react', site: 'acme' })).toEqual({
      package: '@mosetta/react', version: '0.0.11', files: [{ path: 'AUTHORING.md', bytes: 23 }, { path: 'package.json', bytes: 2 }],
    });
    expect(await tool('read_package').call({ package: '@mosetta/react', version: '0.0.11', path: 'AUTHORING.md', lines: 1 })).toMatchObject({ version: '0.0.11', to: 1, total: 2, text: '1\t# Writing tiles' });
    expect(registry.filter((u) => u.endsWith('.tgz')), 'the archive read once').toHaveLength(1);
    await expect(tool('read_package').call({ package: '@mosetta/react', version: '0.0.11', path: 'nope.md' })).rejects.toThrow('has no nope.md');
    await expect(tool('read_package').call({ package: 'Not A Package' })).rejects.toThrow('an npm package name');
  });

  it('calls a server action of the site\'s own tile at the version last released', async () => {
    const { tool, calls } = await tools();
    expect(await tool('call_action').call({ site: 'acme', tile: 'booking', action: 'book', input: { slot: 'mon' } })).toEqual({
      status: 200, tile: '_ns_acme-shop_t_server_n_booking_v_0_0_4', answer: { ok: true, answer: 42 },
    });
    expect(calls.at(-1)).toMatchObject({ url: 'https://acme.mosetta.app/api/server-action/_ns_acme-shop_t_server_n_booking_v_0_0_4/book', method: 'POST', body: { slot: 'mon' } });
    await expect(tool('call_action').call({ site: 'acme', tile: 'Bad Name', action: 'book' })).rejects.toThrow('tile:');
  });
});
