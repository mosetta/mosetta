// Writing → blocks. An article pasted from a document becomes Heading / Text / List+Items /
// Quote blocks: hard wraps inside a paragraph stay one paragraph, blank lines split, list lines
// group, quote lines group (with lazy continuation), images are dropped, inline marks are left
// to the block's own grammar. The vocabulary is resolved from the catalog or from the page.
import { describe, expect, it } from 'vitest';
import { blocksFromText, hasText } from '../../editor/modules/content/pasteText';
import { publishVocabulary, vocabularyFromCatalog, vocabularyFromDoc, vocabularyOf } from '../../editor/modules/content/blockVocabulary';
import { DiContainer } from '../../di/src/di';
import type { ICatalogEntry, IModuleTreeNodeDoc } from '../../content/src/model';

const V = {
  heading: 'H', text: 'T', list: 'L', item: 'I', quote: 'Q',
};
const refs = (blocks: IModuleTreeNodeDoc[]) => blocks.map((b) => `${b.reference}${b.children.length ? `(${b.children.map((c) => c.reference).join(',')})` : ''}`);

describe('blocksFromText', () => {
  it('paragraphs: blank lines split, single newlines join with a space', () => {
    const blocks = blocksFromText('first line\nstill first\n\nsecond', V);
    expect(refs(blocks)).toEqual(['T', 'T']);
    expect(blocks[0].settings).toEqual({ text: 'first line still first', tone: 'default', size: 'default' });
    expect(blocks[1].settings?.text).toBe('second');
  });

  it('headings by hashes (levels 1–4, trailing hashes dropped), lists by bullets or numbers, quotes by >', () => {
    const blocks = blocksFromText('## Title ##\n\n- one\n- **two**\n\n1. a\n2) b\n\n> said\n> and said\n\nafter', V);
    expect(refs(blocks)).toEqual(['H', 'L(I,I)', 'L(I,I)', 'Q(T)', 'T']);
    expect(blocks[0].settings).toEqual({ text: 'Title', level: 2 });
    expect(blocks[1].settings).toEqual({ ordered: false });
    expect(blocks[1].children[1].settings).toEqual({ text: '**two**' });
    expect(blocks[2].settings).toEqual({ ordered: true });
    expect(blocks[3].settings).toEqual({ cite: '' });
    expect(blocks[3].children[0].settings?.text).toBe('said and said');
  });

  it('a bulleted run and a numbered run are two lists; a quote takes a lazy continuation line and blank-line paragraphs', () => {
    expect(refs(blocksFromText('- a\n1. b', V))).toEqual(['L(I)', 'L(I)']);
    const q = blocksFromText('> one\ncontinued\n>\n> two', V);
    expect(refs(q)).toEqual(['Q(T,T)']);
    expect(q[0].children.map((c) => c.settings?.text)).toEqual(['one continued', 'two']);
  });

  it('a lone image line is dropped, windows newlines are fine, ids are placeholders the session renumbers', () => {
    const blocks = blocksFromText('a\r\n\r\n![alt](https://x/y.png)\r\n\r\nb', V);
    expect(refs(blocks)).toEqual(['T', 'T']);
    expect(blocks.map((b) => b.id)).toEqual(['pasted-1', 'pasted-2']);
    expect(blocksFromText('   \n\n', V)).toEqual([]);
    expect(hasText('  \n')).toBe(false);
  });
});

describe('the vocabulary', () => {
  const entry = (name: string, version = '0.0.1'): ICatalogEntry => (({
    id: `_ns_distrojs-ui_t_component_n_${name}_v_${version.replace(/\./g, '_')}`,
    reference: { namespace: 'distrojs-ui', name, version, type: 'component' },
    assets: [], dependencies: [], hasEditor: true,
  }));

  it('from the catalog: the ui-kit version that ships every text block, highest first', () => {
    const all = ['heading', 'text', 'list', 'item', 'quote'];
    expect(vocabularyFromCatalog([...all.map((n) => entry(n)), ...all.map((n) => entry(n, '0.0.2'))])?.text)
      .toBe('_ns_distrojs-ui_t_component_n_text_v_0_0_2');
    expect(vocabularyFromCatalog([entry('text'), entry('heading')]), 'an incomplete kit is no vocabulary').toBeNull();
    expect(vocabularyFromCatalog([]), 'nothing at all').toBeNull();
  });

  it('published again and again — a palette that mounts twice — the latest catalog wins, nothing throws', () => {
    const all = ['heading', 'text', 'list', 'item', 'quote'];
    const di = new DiContainer();
    expect(vocabularyOf(di)).toBeNull();
    publishVocabulary(di, all.map((n) => entry(n)));
    publishVocabulary(di, all.map((n) => entry(n, '0.0.2')));
    expect(vocabularyOf(di)?.text).toBe('_ns_distrojs-ui_t_component_n_text_v_0_0_2');
  });

  it('from the page: the first distrojs-ui block met names the version', () => {
    const doc: IModuleTreeNodeDoc = {
      id: 'root', reference: '_ns_app_t_component_n_main_v_1_0_0', children: [
        { id: 'a', reference: '_ns_other_t_component_n_x_v_9', children: [] },
        { id: 'b', reference: '_ns_distrojs-ui_t_component_n_card_v_0_0_1', children: [] },
      ],
    };
    expect(vocabularyFromDoc(doc)?.item).toBe('_ns_distrojs-ui_t_component_n_item_v_0_0_1');
    expect(vocabularyFromDoc({ id: 'r', reference: '_ns_app_t_component_n_main_v_1', children: [] })).toBeNull();
  });
});
