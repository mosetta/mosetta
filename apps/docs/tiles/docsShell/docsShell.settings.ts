import { settingsOf, styles, z } from '@mosetta/settings';
import { DOCS_SHELL_PARTS } from './docsShellCommon';
import type { IDocsShellSettings } from './docsShellCommon';

export const settings = settingsOf<IDocsShellSettings>()(z.object({
  layoutMode: z.enum(['doc', 'home']).describe('doc for 3-column reading layout, home for wide showcase landing'),
  activePath: z.string().describe('current page route path for sidebar highlighting'),
  sectionLabel: z.string().describe('eyebrow category label shown above the page title'),
  githubUrl: z.string().describe('GitHub repository or source file link'),
  sidebarJson: z.string().describe('JSON array of grouped sidebar navigation sections'),
  tocJson: z.string().describe('JSON array of right-hand "On this page" heading anchors'),
  searchJson: z.string().describe('JSON array of searchable docs entries for the ⌘K command modal'),
  prevJson: z.string().describe('JSON object { title, href, group } for previous page card'),
  nextJson: z.string().describe('JSON object { title, href, group } for next page card'),
  markdownSource: z.string().describe('clean Markdown representation copied by the Copy for LLM button'),
  styles: styles(DOCS_SHELL_PARTS).optional(),
}).describe('Fumadocs-inspired 3-column documentation shell with glass topbar, ⌘K search, grouped sidebar, sticky TOC, and Prev/Next footer'));
