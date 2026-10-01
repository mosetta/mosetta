// An article list's entries are supplied by the server: under the prefix, never a layout,
// never the index page itself, newest first, with the page's own meta (its category too) — or its
// name. The block narrows them to the reader's category and caps them at render, so the server
// hands it everything under the prefix.
import { describe, expect, it } from 'vitest';
import { articleEntries, enrichArticleLists, isArticleListReference } from '../../content/src/articleLists';
import type { IModuleTreeNodeDoc } from '../../content/src/model';

const routes = [
  { pattern: '/blog/old', name: 'old', rev: 1 },
  { pattern: '/blog/new', name: 'newer', rev: 2 },
  { pattern: '/blog', name: 'blog', rev: 1 },
  { pattern: '/_layouts/blog', name: 'blogLayout', rev: 1 },
  { pattern: '/about', name: 'about', rev: 1 },
  { pattern: '/blog/nometa', name: 'nometa', rev: 1 },
];
const metas: Record<string, { title?: string; date?: string; description?: string; category?: string; i18n?: Record<string, { title?: string }> }> = {
  old: { title: 'Old post', date: '2026-01-01', description: 'first', i18n: { ru: { title: 'Старый пост' } } },
  newer: { title: 'New post', date: '2026-09-01', category: 'grammar' },
};
const source = {
  routes: () => Promise.resolve(routes),
  meta: (name: string) => Promise.resolve(metas[name] ?? null),
};

describe('articleEntries', () => {
  it('lists the pages under the prefix, newest first, index and layouts excluded, meta or name', async () => {
    const entries = await articleEntries({ prefix: '/blog/', limit: 50 }, source);
    expect(entries.map((e) => e.name)).toEqual(['newer', 'old', 'nometa']);
    expect(entries[0]).toEqual({ pattern: '/blog/new', name: 'newer', title: 'New post', description: '', image: '', date: '2026-09-01', category: 'grammar' });
    expect(entries[1].category, 'no category → empty').toBe('');
    expect(entries[2].title, 'no meta → the name stands in').toBe('nometa');
  });

  it('carries the words of other languages along — the block picks the reader\'s', async () => {
    const entries = await articleEntries({ prefix: '/blog/' }, source);
    expect(entries[1].i18n).toEqual({ ru: { title: 'Старый пост' } });
    expect('i18n' in entries[0], 'nothing translated → no field').toBe(false);
  });

  it('hands over everything under the prefix whatever the limit (the block caps after filtering); the prefix is a folder; a non-path falls back to everything but layouts', async () => {
    expect((await articleEntries({ prefix: '/blog/', limit: 1 }, source)).map((e) => e.name)).toEqual(['newer', 'old', 'nometa']);
    expect((await articleEntries({ prefix: '/blog' }, source)).map((e) => e.name)).toEqual(['newer', 'old', 'nometa']);
    expect((await articleEntries({ prefix: 'nope' }, source)).map((e) => e.name).sort()).toEqual(['about', 'blog', 'newer', 'nometa', 'old']);
  });
});

describe('enrichArticleLists', () => {
  it('fills every articleList block in the tree, chrome included, and leaves the rest alone', async () => {
    const LIST = '_ns_mosetta-blog_t_component_n_articleList_v_0_0_1';
    const doc: IModuleTreeNodeDoc = {
      id: 'root', reference: '_ns_app_t_component_n_main_v_1', children: [
        { id: 'a', reference: '_ns_mosetta-ui_t_component_n_text_v_0_0_1', children: [], settings: { text: 'x' } },
        { id: 'n1/list', reference: LIST, children: [], settings: { prefix: '/blog/', limit: 1 } },
      ],
    };
    const out = await enrichArticleLists(doc, source);
    expect(out.children[0].settings).toEqual({ text: 'x' });
    expect((out.children[1].settings as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual(['newer', 'old', 'nometa']);
    expect(isArticleListReference(LIST)).toBe(true);
  });
});
