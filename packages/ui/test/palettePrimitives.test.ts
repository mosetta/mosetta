import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Inline } from '../src/components/inline';
import { Stack } from '../src/components/stack';
import { Blockquote, Heading, List, ListItem, Text } from '../src/components/typography';

it('renders semantic article blocks and keeps only safe links in inline text', () => {
  const html = renderToStaticMarkup(h(Stack, { gap: 'lg' },
    h(Heading, { level: 1 }, 'Blog'),
    h(Text, { tone: 'muted' }, h(Inline, { text: '**Bold** _italic_ `code` [see](/blog) [unsafe](javascript:bad)' })),
    h(List, { ordered: true }, h(ListItem, null, 'First')),
    h(Blockquote, { cite: 'Author' }, 'Quote'),
  ));
  for (const tag of ['h1', 'strong', 'em', 'code', 'ol', 'li', 'blockquote', 'footer']) expect(html).toContain('<' + tag);
  expect(html).toContain('href="/blog"');
  expect(html).toContain('unsafe');
  expect(html).not.toContain('javascript:');
  expect(html).toContain('dui:gap-6');
  expect(html).toContain('— Author');
});
