import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';
import { SYNTHETIC_PNG } from './env.mjs';

const scopeTitle = 'Archive contributors';
const roleTitle = 'Archive reader';
const roleId = 'archive-reader';
const palette = '@mosetta/blog-kit';
const artAlt = 'Archive test picture';
const notesText = 'Restore these notes with their original scope.';
const journalSummary = 'Published the archive verification pages.';
const resourceUrl = 'https://example.com/';
const mainRoute = '/archive-home';
const guideRoute = '/archive-guide';
const mainFirst = 'Archive page first revision';
const mainLive = 'Archive page live revision';
const mainDraft = 'Archive page awaiting publication';
const guideLive = 'Archive guide in its custom scope';
const prefabText = 'Original archive card text';
const prefabPlacement = 'Restored custom prefab placement';
const themeStorageKey = 'canary-portable-theme';

async function siteJson(context, origin, path, input, method = 'POST') {
  const verb = input === undefined ? 'GET' : method;
  const response = await context.request.fetch(`${origin}${path}`, {
    method: verb,
    headers: { 'sec-fetch-site': 'same-origin', ...(input === undefined ? {} : { origin }) },
    ...(input === undefined ? {} : { data: input }),
  });
  expect(response.status(), `${verb} ${path}`).toBe(200);
  return response.json();
}

export async function memoryModule(env) {
  const code = new URL(env.frontOrigin);
  code.hostname = `code.${code.hostname}`;
  let version = null;
  for (const catalogPath of ['/projects/editor/index.json', '/projects/platform/index.json']) {
    const response = await fetch(new URL(catalogPath, code), { signal: AbortSignal.timeout(20_000) });
    if (response.status !== 200) continue;
    const index = await response.json();
    const candidate = index?.palettes?.['@mosetta/editor']?.latest;
    if (typeof candidate === 'string' && /^\d+\.\d+\.\d+/.test(candidate)) {
      version = candidate;
      break;
    }
  }
  expect(version, 'released editor palette').toMatch(/^\d+\.\d+\.\d+/);
  return `/api/server-action/@mosetta/editor@${version}/memory/server`;
}

async function writeMemory(context, origin, modulePath, call, scopeId) {
  const initial = await call('read_notes');
  if (initial) {
    expect(await call('edit_notes', { target: initial.target, rev: initial.rev, text: notesText })).toMatchObject({ ok: true });
  } else {
    expect(await call('create_notes', { scopeId, text: notesText })).toMatchObject({ ok: true });
  }
  expect(await siteJson(context, origin, `${modulePath}/linkResource`, {
    scopeId,
    link: { kind: 'web', url: resourceUrl },
  })).toMatchObject({ ok: true });
  expect(await siteJson(context, origin, `${modulePath}/addJournal`, {
    scopeId, source: 'editor', action: 'publish_page', summary: journalSummary,
  })).toMatchObject({ ok: true });
  return call('read_notes');
}

async function uploadMedia(call) {
  const sha256 = createHash('sha256').update(SYNTHETIC_PNG).digest('hex');
  const ticket = await call('media_upload_url', {
    scopeId: 'common', name: 'archive.png', type: 'image/png', size: SYNTHETIC_PNG.length, sha256,
  });
  const uploadResponse = await fetch(ticket.upload.url, {
    method: ticket.upload.method || 'PUT', headers: ticket.upload.headers, body: SYNTHETIC_PNG,
    signal: AbortSignal.timeout(30_000),
  });
  const uploadStatus = uploadResponse.status;
  await uploadResponse.body?.cancel();
  expect(uploadStatus, 'presigned media upload').toBeGreaterThanOrEqual(200);
  expect(uploadStatus, 'presigned media upload').toBeLessThan(300);
  const saved = await call('complete_media', { ticket: ticket.ticket });
  expect(saved.reference).toMatch(/^\/__mosetta__\/media\/resource\//);
  const { url } = await call('publish_media', { resourceId: saved.resourceId, incarnation: saved.incarnation });
  return { reference: saved.reference, sourceUrl: url };
}

const publish = (call, draft, title, kind = 'pages') => call('publish_page', {
  name: draft.name, target: draft.target, draftId: draft.draftId, title, kind,
});

export async function createFixturePage(call, input) {
  try {
    return await call('create_page', input);
  } catch (error) {
    if (error?.status !== 503) throw error;
    // The gateway can lose the response after the site commits the first draft.
    const pages = await call('list_pages', { scopeId: input.scopeId });
    const candidate = pages.find((page) => page.name === input.name && page.scopeId === input.scopeId);
    const draftId = candidate?.live === null && candidate.drafts?.length === 1 ? candidate.drafts[0].draftId : undefined;
    if (!draftId) throw error;

    const draft = await call('read_page', { name: input.name, draftId, format: 'full' });
    if (!draft.target || draft.seq !== 1 || draft.page?.pattern !== input.pattern || draft.page?.meta?.title !== input.meta?.title) {
      throw error;
    }
    console.warn(`[archive fixture] MCP create_page returned HTTP 503 after committing ${input.name}; read back its first draft`);
    return { name: input.name, draftId, target: draft.target };
  }
}

async function editTheme(call) {
  const kind = 'prefabs';
  const name = 'theme';
  const theme = (await call('list_pages', { kind })).find((entry) => entry.name === name);
  expect(theme?.live, 'starter theme prefab is published').toBeGreaterThan(0);
  const { live } = theme;
  const { target, page } = await call('read_page', { kind, name, rev: live, format: 'full' });
  const blocks = [...page.children];
  let themeNode;
  while (blocks.length) {
    const child = blocks.shift();
    if (child.settings?.storageKey && Array.isArray(child.settings.themes)) {
      themeNode = child;
      break;
    }
    blocks.push(...(child.children || []));
  }
  expect(themeNode, 'starter theme contains theme settings').toBeDefined();
  const draft = await call('create_draft', { name, target, kind });
  const { seq } = await call('read_page', { name, kind, draftId: draft.draftId });
  await call('edit_draft', {
    name, kind, target: draft.target, draftId: draft.draftId, seq,
    ops: [{ op: 'set', node: themeNode.id, path: ['storageKey'], value: themeStorageKey }],
  });
  const published = await publish(call, { ...draft, name }, 'Archive theme setting', kind);
  return { node: themeNode.id, originalRev: live, live: published.live, originalValue: themeNode.settings.storageKey };
}

export async function configureArchiveSource(context, origin) {
  const scopes = await siteJson(context, origin, '/__mosetta__/scopes');
  const { scope } = await siteJson(context, origin, '/__mosetta__/scopes', {
    revision: scopes.revision, change: { do: 'create', fields: { title: scopeTitle, description: 'Content in the site archive' } },
  });
  expect(scope?.id).toBeTruthy();
  const members = await siteJson(context, origin, '/__mosetta__/members');
  const allowance = { permission: 'content.read', scopeId: scope.id };
  await siteJson(context, origin, '/__mosetta__/members', {
    revision: members.revision,
    change: { do: 'define', role: { projectId: members.projectId, id: roleId, title: roleTitle, allowances: [allowance], includes: [] } },
  });
  const distributions = await siteJson(context, origin, '/__mosetta__/distributions');
  expect(distributions.distributions).toContainEqual(expect.objectContaining({ namespace: palette, base: false }));
  await siteJson(context, origin, '/__mosetta__/distributions', { disabled: [palette] }, 'PUT');
  return scope.id;
}

export async function seedSiteArchive(context, origin, call, modulePath, scopeId) {
  const memory = await writeMemory(context, origin, modulePath, call, scopeId);
  const { blocks } = await call('list_blocks');
  const heading = blocks.find((block) => /\/heading(?:\/component)?$/.test(block.reference));
  const image = blocks.find((block) => /\/image(?:\/component)?$/.test(block.reference));
  expect(heading?.reference, 'heading offered by the site').toBeTruthy();
  expect(image?.reference, 'image offered by the site').toBeTruthy();
  const theme = await editTheme(call);
  const card = await call('create_prefab', {
    name: 'archiveCard', scopeId, children: [{ id: 'cardTitle', reference: heading.reference, settings: { text: prefabText, level: 2 } }],
    fields: [{ node: 'cardTitle', setting: 'text', label: 'Card title' }],
  });
  await publish(call, card, 'Archive card', 'prefabs');
  const media = await uploadMedia(call);
  const pageHeading = (text, level) => ({ id: 'title', reference: heading.reference, settings: { text, level }, children: [] });
  const first = await createFixturePage(call, {
    name: 'archiveHome', scopeId: 'common', pattern: mainRoute, preset: false,
    meta: { title: mainFirst }, children: [pageHeading(mainFirst, 1)],
  });
  const firstPublished = await publish(call, first, 'Archive page revision one');
  const setTitle = async (target, text, level) => {
    const draft = await call('create_draft', { name: first.name, target });
    const { seq, page } = await call('read_page', { name: first.name, draftId: draft.draftId, format: 'full' });
    return call('save_draft', {
      name: first.name, target: draft.target, draftId: draft.draftId, seq,
      page: { ...page, meta: { ...page.meta, title: text }, children: [pageHeading(text, level)] },
    });
  };
  const secondPublished = await publish(call, await setTitle(firstPublished.target, mainLive, 2), 'Archive page revision two');
  const draft = await setTitle(secondPublished.target, mainDraft, 3);
  const guide = await createFixturePage(call, {
    name: 'archiveGuide', scopeId, pattern: guideRoute, meta: { title: guideLive },
    children: [
      { id: 'guideTitle', reference: heading.reference, settings: { text: guideLive, level: 1 }, children: [] },
      { id: 'card', reference: card.reference, settings: { fields: { cardTitle: { text: prefabPlacement } } }, children: [] },
      { id: 'picture', reference: image.reference, settings: { src: media.reference, alt: artAlt, rounded: false }, children: [] },
    ],
  });
  await publish(call, guide, 'Archive guide');
  return { sourceOrigin: origin, scopeId, memory, theme, media, firstRev: firstPublished.live, liveRev: secondPublished.live, draft };
}

export async function verifyArchiveMetadata(context, origin, call, modulePath, fixture) {
  const { scopeId, theme, media, draft } = fixture;
  const [scopes, members, project, memory, pages, prefabs] = await Promise.all([
    siteJson(context, origin, '/__mosetta__/scopes'), siteJson(context, origin, '/__mosetta__/members'),
    siteJson(context, origin, '/__mosetta__/project'), siteJson(context, origin, `${modulePath}/readHomeMemory`, {}),
    call('list_pages'), call('list_pages', { kind: 'prefabs' }),
  ]);
  expect(scopes.scopes).toContainEqual(expect.objectContaining({ id: scopeId, title: scopeTitle }));
  expect(members.roles).toContainEqual(expect.objectContaining({
    id: roleId, title: roleTitle, allowances: [{ permission: 'content.read', scopeId }],
  }));
  expect(project.disabledDistributions).toContain(palette);
  expect(memory.notes).toMatchObject({ text: notesText, rev: fixture.memory.rev, scopeId: fixture.memory.scopeId });
  expect(memory.resources).toContainEqual(expect.objectContaining({ kind: 'web', href: resourceUrl, scopeId }));
  expect(memory.entries).toContainEqual(expect.objectContaining({ summary: journalSummary, scopeId, source: 'editor' }));
  expect(pages).toContainEqual(expect.objectContaining({ name: 'archiveGuide', scopeId, route: guideRoute }));
  expect(pages).toContainEqual(expect.objectContaining({
    name: 'archiveHome', route: mainRoute, live: fixture.liveRev,
    drafts: expect.arrayContaining([expect.objectContaining({ draftId: draft.draftId, seq: draft.seq, baseRev: fixture.liveRev })]),
  }));
  expect(prefabs).toContainEqual(expect.objectContaining({ name: 'archiveCard', scopeId, live: 1 }));
  expect(prefabs).toContainEqual(expect.objectContaining({ name: 'theme', live: theme.live }));
  const assertNode = async (query, settings) => {
    expect(await call('read_node', query)).toMatchObject({ node: { settings } });
  };
  await assertNode({ name: 'archiveHome', node: 'title', rev: fixture.firstRev }, { text: mainFirst, level: 1 });
  await assertNode({ name: 'archiveHome', node: 'title', rev: fixture.liveRev }, { text: mainLive, level: 2 });
  await assertNode({ name: 'archiveHome', node: 'title', draftId: draft.draftId }, { text: mainDraft, level: 3 });
  await assertNode({ name: 'archiveGuide', node: 'picture' }, { src: media.reference, alt: artAlt, rounded: false });
  await assertNode({ name: 'archiveCard', kind: 'prefabs', node: 'cardTitle' }, { text: prefabText });
  await assertNode({ name: 'theme', kind: 'prefabs', node: theme.node, rev: theme.originalRev }, { storageKey: theme.originalValue });
  await assertNode({ name: 'theme', kind: 'prefabs', node: theme.node }, { storageKey: themeStorageKey });
}

export async function verifyArchivePages(page, origin, fixture) {
  expect((await page.goto(`${origin}${mainRoute}`))?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: mainLive, level: 2 })).toBeVisible();
  await expect(page.getByText(mainDraft)).toHaveCount(0);
  expect((await page.goto(`${origin}${guideRoute}`))?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: guideLive, level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: prefabPlacement, level: 2 })).toBeVisible();
  const picture = page.getByRole('img', { name: artAlt });
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((img) => img.complete && img.naturalWidth)).toBe(1);
  const media = await page.request.get(`${origin}${fixture.media.reference}`);
  expect(media.status()).toBe(200);
  if (origin === fixture.sourceOrigin) {
    expect(media.url()).toBe(fixture.media.sourceUrl);
  } else {
    expect(media.url(), 'restored media is served from the target storage').not.toBe(fixture.media.sourceUrl);
  }
  expect(await media.body()).toEqual(SYNTHETIC_PNG);
}

export async function publishRestoredArchiveDraft(page, origin, call, fixture) {
  const draft = await call('read_page', { name: 'archiveHome', draftId: fixture.draft.draftId });
  const revised = await publish(call, draft, 'Publish the restored archive draft');
  expect(revised.live).toBeGreaterThan(fixture.liveRev);
  expect((await page.goto(`${origin}${mainRoute}`))?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: mainDraft, level: 3 })).toBeVisible();
}
