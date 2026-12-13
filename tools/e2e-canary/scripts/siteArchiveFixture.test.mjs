import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixturePage } from '../lib/siteArchive.mjs';

const input = { name: 'archiveGuide', scopeId: 'contributors', pattern: '/archive-guide', meta: { title: 'Archive guide' } };
const target = { resourceId: 'guide', incarnation: 'fixture' };
const draftId = 'guide-draft';
const candidate = { name: input.name, scopeId: input.scopeId, live: null, drafts: [{ draftId }] };
const committed = { target, seq: 1, page: { pattern: input.pattern, meta: input.meta } };

function client(status, pages, draft = committed) {
  const failure = Object.assign(new Error(`MCP create_page HTTP ${status}`), { status });
  const calls = [];
  const call = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'create_page') throw failure;
    if (tool === 'list_pages') return pages;
    if (tool === 'read_page') return draft;
    throw new Error(`Unexpected tool ${tool}`);
  };
  return { call, calls, failure };
}

test('reads back the committed first draft after an unavailable create response', async () => {
  const { call, calls } = client(503, [candidate]);
  const page = await createFixturePage(call, input);
  assert.deepEqual(page, { name: input.name, draftId, target });
  assert.deepEqual(calls, [
    { tool: 'create_page', args: input },
    { tool: 'list_pages', args: { scopeId: input.scopeId } },
    { tool: 'read_page', args: { name: input.name, draftId, format: 'full' } },
  ]);
});

test('surfaces the original error for missing, ambiguous or mismatched drafts', async () => {
  for (const [pages, draft] of [
    [[], committed],
    [[{ ...candidate, drafts: [{ draftId }, { draftId: 'other-draft' }] }], committed],
    [[candidate], { ...committed, page: { ...committed.page, pattern: '/different' } }],
  ]) {
    const { call, calls, failure } = client(503, pages, draft);
    await assert.rejects(createFixturePage(call, input), (error) => error === failure);
    assert.equal(calls.filter(({ tool }) => tool === 'create_page').length, 1);
  }
});

test('leaves authorization errors untouched and performs no readback', async () => {
  const { call, calls, failure } = client(403, [candidate]);
  await assert.rejects(createFixturePage(call, input), (error) => error === failure);
  assert.deepEqual(calls, [{ tool: 'create_page', args: input }]);
});
