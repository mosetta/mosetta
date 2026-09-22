// Pasting WRITING into a page of BLOCKS. A content manager writes in a document, then pastes:
// the text arrives as plain text or markdown, and it becomes a run of blocks — Heading, Text,
// List with Items, Quote with a Text inside. Writing stays writing at the door; the page holds
// composition only. Inline marks (**bold**, [link](url)) stay inside the strings — that is
// the block's own grammar, not this splitter's business.
import type { IModuleTreeNodeDoc } from '@distrojs/content';

/** the references the splitter builds with — one distribution's text blocks at one version */
export interface IBlockVocabulary {
  readonly heading: string;
  readonly text: string;
  readonly list: string;
  readonly item: string;
  readonly quote: string;
}

type TLine
  = | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'item'; ordered: boolean; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'blank' };

const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const BULLET_RE = /^\s*[-*•]\s+(.+)$/;
const NUMBERED_RE = /^\s*\d+[.)]\s+(.+)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
// a lone image line — a picture is a block of its own kind, not text; it is dropped, not pasted
const IMAGE_RE = /^\s*!\[[^\]]*]\([^)]*\)\s*$/;

function classify(raw: string): TLine {
  const line = raw.replace(/\s+$/, '');
  if (!line.trim() || IMAGE_RE.test(line)) return { kind: 'blank' };
  const heading = HEADING_RE.exec(line);
  if (heading) return { kind: 'heading', level: heading[1].length as 1 | 2 | 3 | 4, text: heading[2] };
  const bullet = BULLET_RE.exec(line);
  if (bullet) return { kind: 'item', ordered: false, text: bullet[1] };
  const numbered = NUMBERED_RE.exec(line);
  if (numbered) return { kind: 'item', ordered: true, text: numbered[1] };
  const quote = QUOTE_RE.exec(line);
  if (quote) return { kind: 'quote', text: quote[1] };
  return { kind: 'text', text: line.trim() };
}

/** the paste has real words in it, not just whitespace */
export const hasText = (text: string): boolean => text.trim().length > 0;

/**
 * Plain text or markdown → blocks. Consecutive text lines are ONE paragraph (a hard wrap inside
 * a paragraph is not a paragraph break; a blank line is), consecutive items one list,
 * consecutive quote lines one quote. Ids are placeholders — the session renumbers on paste.
 */
export function blocksFromText(text: string, vocab: IBlockVocabulary): IModuleTreeNodeDoc[] {
  const blocks: IModuleTreeNodeDoc[] = [];
  let seq = 0;
  const id = () => `pasted-${++seq}`;
  const textNode = (value: string): IModuleTreeNodeDoc => ({
    id: id(), reference: vocab.text, settings: { text: value, tone: 'default', size: 'default' }, children: [],
  });

  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let quote: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length) blocks.push(textNode(paragraph.join(' ')));
    paragraph = [];
  };
  const flushList = () => {
    if (list) {
      blocks.push({
        id: id(),
        reference: vocab.list,
        settings: { ordered: list.ordered },
        children: list.items.map((item) => ({ id: id(), reference: vocab.item, settings: { text: item }, children: [] })),
      });
    }
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) {
      // blank quote lines split it into paragraphs inside the one quotation
      const paragraphs = quote.join('\n').split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
      blocks.push({ id: id(), reference: vocab.quote, settings: { cite: '' }, children: paragraphs.map(textNode) });
    }
    quote = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = classify(raw);
    switch (line.kind) {
      case 'blank':
        flushParagraph();
        flushList();
        if (quote.length) quote.push('');
        break;
      case 'heading':
        flushAll();
        blocks.push({ id: id(), reference: vocab.heading, settings: { text: line.text, level: line.level }, children: [] });
        break;
      case 'item':
        flushParagraph();
        flushQuote();
        if (list && list.ordered !== line.ordered) flushList();
        list ??= { ordered: line.ordered, items: [] };
        list.items.push(line.text);
        break;
      case 'quote':
        flushParagraph();
        flushList();
        quote.push(line.text);
        break;
      case 'text':
        flushList();
        if (quote.length && quote[quote.length - 1] !== '') {
          quote.push(line.text); // a lazy continuation line belongs to the quote above it
        } else {
          flushQuote();
          paragraph.push(line.text);
        }
        break;
      default:
    }
  }
  flushAll();
  return blocks;
}
