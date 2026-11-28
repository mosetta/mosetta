import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import { CODE_SITE_PROP, codeSchema, parseCodeSiteArg } from './mcpPaletteClient';
import type { McpPaletteClient, TCodeArgs } from './mcpPaletteClient';
import { LINES_DEFAULT, LINES_MAX, McpTextEditor } from './mcpTextEditor';
import type { ITextEdit } from './mcpTextEditor';

/** Maximum total characters returned by a single `read_code` call across all files. */
const READ_CHARS_MAX = 120_000;

/**
 * MCP toolset for reading, searching, and atomically editing a site's tile palette sources.
 */
export class McpCodeEditToolset {
  constructor(private readonly palette: McpPaletteClient) {}

  tools(): IMcpTool[] {
    return [
      this.readCodeTool(),
      this.searchCodeTool(),
      this.editCodeTool(),
    ];
  }

  private readCodeTool(): IMcpTool {
    return {
      name: 'read_code',
      title: 'Read the site\'s code',
      description: 'The site\'s own tile palette, as the platform keeps it. Without `files`: every file with its size and line count, and the snapshot the next edit_code names. With `files`: those files\' lines, numbered — each from `from` (default 1), `lines` of them (default 400); several files in one call.',
      inputSchema: codeSchema({
        site: CODE_SITE_PROP,
        files: {
          type: 'array',
          maxItems: 50,
          items: codeSchema({
            path: { type: 'string' },
            from: { type: 'integer', minimum: 1 },
            lines: { type: 'integer', minimum: 1, maximum: LINES_MAX },
          }, ['path']),
          description: 'the files to read, by path, each with an optional range',
        },
      }, ['site']),
      annotations: { readOnlyHint: true },
      call: (args) => this.readCode(args),
    };
  }

  private async readCode(args: TCodeArgs): Promise<unknown> {
    const site = parseCodeSiteArg(args);
    const { snapshot, files } = await this.palette.sourcesOf(site);
    const asked = Array.isArray(args.files) ? args.files as { path?: unknown; from?: unknown; lines?: unknown }[] : [];
    const head = snapshot === null
      ? { snapshot: null, note: 'no sources yet — these are a new palette\'s files; the first edit_code names base null' }
      : { snapshot };
    if (!asked.length) {
      return {
        ...head,
        files: Object.entries(files).map(([path, text]) => ({
          path,
          bytes: new TextEncoder().encode(text).byteLength,
          lines: McpTextEditor.numbered(text, 1, 1).total,
        })),
      };
    }
    let budget = READ_CHARS_MAX;
    const read = asked.map((file) => {
      const path = typeof file.path === 'string' ? file.path : '';
      const text = files[path];
      if (text === undefined) return { path, missing: true };
      const part = McpTextEditor.numbered(
        text,
        typeof file.from === 'number' ? file.from : 1,
        typeof file.lines === 'number' ? file.lines : LINES_DEFAULT,
      );
      if (part.text.length > budget) {
        return { path, from: part.from, total: part.total, skipped: 'past the most one read gives — read it in another call' };
      }
      budget -= part.text.length;
      return { path, from: part.from, to: part.to, total: part.total, text: part.text };
    });
    return { ...head, files: read };
  }

  private searchCodeTool(): IMcpTool {
    return {
      name: 'search_code',
      title: 'Search the site\'s code',
      description: 'Every line of the site\'s palette a regular expression matches, as `file:line: text` — at most 100. `path` narrows it to files under a folder (`tiles/booking/`).',
      inputSchema: codeSchema({
        site: CODE_SITE_PROP,
        pattern: { type: 'string', description: 'a JavaScript regular expression' },
        path: { type: 'string' },
        ignoreCase: { type: 'boolean' },
      }, ['site', 'pattern']),
      annotations: { readOnlyHint: true },
      call: (args) => this.searchCode(args),
    };
  }

  private async searchCode(args: TCodeArgs): Promise<unknown> {
    const site = parseCodeSiteArg(args);
    if (typeof args.pattern !== 'string' || !args.pattern) throw new McpToolError('pattern: a regular expression');
    const { snapshot, files } = await this.palette.sourcesOf(site);
    const found = McpTextEditor.searchFiles(files, args.pattern, {
      path: typeof args.path === 'string' ? args.path : '',
      ignoreCase: args.ignoreCase === true,
    });
    return { snapshot, matches: found.matches, ...(found.more ? { more: found.more } : {}) };
  }

  private editCodeTool(): IMcpTool {
    return {
      name: 'edit_code',
      title: 'Change the site\'s code',
      description: [
        'Changes the site\'s palette in ONE new snapshot over `base` — the snapshot read (null while there are no sources yet): all of it, or nothing.',
        '`edits`: [{path, old, new, all?}] — `old` is exact text of the file (copy it from read_code without the line numbers), found once unless `all`; edits apply in order.',
        '`write`: {path: text} — whole files, new or replaced (short files, new ones). `remove`: [path].',
        'Refused when somebody changed the sources after `base` — read them again.',
      ].join(' '),
      inputSchema: codeSchema({
        site: CODE_SITE_PROP,
        base: { type: ['integer', 'null'], description: 'the snapshot read_code gave; null for the first change' },
        edits: {
          type: 'array',
          maxItems: 100,
          items: codeSchema({
            path: { type: 'string' },
            old: { type: 'string' },
            new: { type: 'string' },
            all: { type: 'boolean' },
          }, ['path', 'old', 'new']),
        },
        write: { type: 'object', additionalProperties: { type: 'string' }, description: 'whole files by path' },
        remove: { type: 'array', items: { type: 'string' } },
      }, ['site', 'base']),
      call: (args) => this.editCode(args),
    };
  }

  private async editCode(args: TCodeArgs): Promise<unknown> {
    const site = parseCodeSiteArg(args);
    if (!(args.base === null || Number.isInteger(args.base))) {
      throw new McpToolError('base: the snapshot read_code gave, or null');
    }
    const edits = Array.isArray(args.edits) ? args.edits as ITextEdit[] : [];
    const write = args.write && typeof args.write === 'object' && !Array.isArray(args.write)
      ? args.write as Record<string, string>
      : {};
    const remove = Array.isArray(args.remove) ? args.remove.filter((path): path is string => typeof path === 'string') : [];
    if (!edits.length && !Object.keys(write).length && !remove.length) {
      throw new McpToolError('nothing to change: give edits, write or remove');
    }
    const { snapshot, files } = await this.palette.sourcesOf(site);
    if (snapshot !== args.base) {
      throw new McpToolError(`the sources are at ${snapshot ?? 'nothing yet'}, not ${String(args.base)} — read them again`);
    }
    const both = edits.find((edit) => write[edit.path] !== undefined);
    if (both) throw new McpToolError(`${both.path}: both written whole and edited — do one`);
    const changed = { ...McpTextEditor.applyTextEdits(files, edits), ...write };
    const { answer } = await this.palette.onPalette(site, 'sources', { base: args.base, write: changed, remove });
    return {
      snapshot: answer.snapshot,
      base: answer.base,
      changed: Object.keys(changed),
      ...(remove.length ? { removed: remove } : {}),
    };
  }
}
