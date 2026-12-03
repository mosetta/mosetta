// Shared types, JSON parsers, and client-side search ranker for `@mosetta/docs/docsShell`.
import type { TStyles } from '@mosetta/core';
import type { IStylerPart } from '@mosetta/ui';

export interface INavItem {
  readonly title: string;
  readonly href: string;
  readonly badge?: string;
}

export interface INavGroup {
  readonly label: string;
  readonly items: readonly INavItem[];
}

export interface ITocItem {
  readonly title: string;
  readonly anchor: string;
  readonly level: number;
}

export interface ISearchEntry {
  readonly title: string;
  readonly href: string;
  readonly group: string;
  readonly snippet: string;
}

export interface IPageLink {
  readonly title: string;
  readonly href: string;
  readonly group?: string;
}

export type TDocsTheme = 'dark' | 'light';

export interface IDocsShellSettings {
  readonly layoutMode: 'doc' | 'home';
  readonly activePath: string;
  readonly sectionLabel: string;
  readonly githubUrl: string;
  readonly sidebarJson: string;
  readonly tocJson: string;
  readonly searchJson: string;
  readonly prevJson: string;
  readonly nextJson: string;
  readonly markdownSource: string;
  readonly styles?: TStyles;
}

export const DOCS_SHELL_PARTS: readonly IStylerPart[] = [
  { name: 'root', label: 'Docs shell' },
];

export const DOCS_SHELL_DEFAULTS: IDocsShellSettings = {
  layoutMode: 'doc',
  activePath: '/',
  sectionLabel: '',
  githubUrl: 'https://github.com/mosetta/mosetta',
  sidebarJson: '[]',
  tocJson: '[]',
  searchJson: '[]',
  prevJson: '',
  nextJson: '',
  markdownSource: '',
};

export class DocsShellCodec {
  static parseArray<T>(raw: unknown): readonly T[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed as T[] : [];
    } catch {
      // fallback: malformed navigation/TOC JSON degrades gracefully to empty list
      return [];
    }
  }

  static parseLink(raw: unknown): IPageLink | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const obj = parsed as Partial<IPageLink>;
      return typeof obj.title === 'string' && typeof obj.href === 'string'
        ? { title: obj.title, href: obj.href, group: typeof obj.group === 'string' ? obj.group : undefined }
        : null;
    } catch {
      // fallback: malformed prev/next JSON hides the link
      return null;
    }
  }

  static search(entries: readonly ISearchEntry[], query: string, limit = 12): readonly ISearchEntry[] {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return entries.slice(0, limit);
    const scored: { readonly entry: ISearchEntry; readonly score: number }[] = [];
    for (const entry of entries) {
      const titleLow = entry.title.toLowerCase();
      const groupLow = entry.group.toLowerCase();
      const snippetLow = entry.snippet.toLowerCase();
      const hay = `${titleLow} ${groupLow} ${snippetLow} ${entry.href.toLowerCase()}`;
      if (!terms.every((t) => hay.includes(t))) continue;
      let score = 0;
      for (const t of terms) {
        if (titleLow === t) score += 20;
        else if (titleLow.startsWith(t)) score += 12;
        else if (titleLow.includes(t)) score += 8;
        else if (groupLow.includes(t)) score += 4;
        else score += 2;
      }
      scored.push({ entry, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.entry);
  }
}

export class DocsPageScrollbar {
  static css(theme: TDocsTheme): string {
    const ink = theme === 'light' ? '15, 23, 42' : '244, 244, 245';
    const page = theme === 'light' ? '#ffffff' : '#09090b';
    return [
      `html { scrollbar-width: thin; scrollbar-color: rgb(${ink} / 0.22) ${page}; }`,
      '@supports selector(::-webkit-scrollbar) {',
      '  html { scrollbar-width: auto; scrollbar-color: auto; }',
      `  html::-webkit-scrollbar { width: 12px; background: ${page}; }`,
      '  html::-webkit-scrollbar-track { background: transparent; margin: 10px 0; }',
      `  html::-webkit-scrollbar-thumb { border: 4px solid transparent; border-radius: 999px; background-clip: padding-box; background-color: rgb(${ink} / 0.22); }`,
      `  html::-webkit-scrollbar-thumb:hover { background-color: rgb(${ink} / 0.36); }`,
      '}',
    ].join('\n');
  }
}
