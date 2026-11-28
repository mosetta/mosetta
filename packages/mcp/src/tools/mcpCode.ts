// THE CODE TOOLS an assistant writes a site's own blocks with: the site's tile palette, whose
// sources the platform keeps. Files are read by line ranges and searched, changed by exact text
// (all of a change in one snapshot, over the snapshot read), checked — built as a release builds
// them, nothing kept — and released as the next version. Beside them: the framework's packages
// read at the version the palette names (their code, their AUTHORING.md), and a server action of
// the site called the way a page calls it.
import type { IPerson } from '@mosetta/tenancy';
import { versionOf } from '@mosetta/host-platform/palettes';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import { McpCodeEditToolset } from './mcpCodeEditToolset';
import {
  CODE_INSTRUCTIONS,
  CODE_SITE_PROP,
  CODE_TOOL_NAMES,
  DEFAULT_NPM_REGISTRY,
  McpPaletteClient,
  VERSION_RE,
  codeSchema,
  parseCodeSiteArg,
} from './mcpPaletteClient';
import type { ICodeReach, IPaletteSources, TCodeArgs } from './mcpPaletteClient';
import { LINES_DEFAULT, LINES_MAX, McpTextEditor } from './mcpTextEditor';
import type { INumberedText, ISearchFilesOptions, ISearchFilesResult, ITextEdit } from './mcpTextEditor';

export {
  CODE_INSTRUCTIONS,
  CODE_TOOL_NAMES,
  DEFAULT_NPM_REGISTRY,
  McpCodeEditToolset,
  McpPaletteClient,
  McpTextEditor,
};
export type {
  ICodeReach,
  INumberedText,
  IPaletteSources,
  ISearchFilesOptions,
  ISearchFilesResult,
  ITextEdit,
};

const PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const TILE_RE = /^[a-z][A-Za-z0-9]*$/;
const ACTION_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const decoder = new TextDecoder();

/** @deprecated Use `McpTextEditor.numbered` instead. */
export function numbered(text: string, from = 1, lines = LINES_DEFAULT): INumberedText {
  return McpTextEditor.numbered(text, from, lines);
}

/** @deprecated Use `McpTextEditor.applyTextEdits` instead. */
export function applyTextEdits(
  files: Readonly<Record<string, string>>,
  edits: readonly ITextEdit[],
): Record<string, string> {
  return McpTextEditor.applyTextEdits(files, edits);
}

/** @deprecated Use `McpTextEditor.searchFiles` instead. */
export function searchFiles(
  files: Readonly<Record<string, string>>,
  pattern: string,
  options?: ISearchFilesOptions,
): ISearchFilesResult {
  return McpTextEditor.searchFiles(files, pattern, options);
}

/** @deprecated Use `McpTextEditor.packageFiles` instead. */
export function packageFiles(tarball: Uint8Array): Promise<Map<string, Uint8Array>> {
  return McpTextEditor.packageFiles(tarball);
}

/**
 * MCP toolset for checking, drafting, releasing, and testing a site's tile palette,
 * composed with `McpCodeEditToolset` for source reading, search, and edits.
 */
export class McpCodeToolset {
  private readonly palette: McpPaletteClient;

  private readonly editor: McpCodeEditToolset;

  constructor(reach: ICodeReach, caller: IPerson) {
    this.palette = new McpPaletteClient(reach, caller);
    this.editor = new McpCodeEditToolset(this.palette);
  }

  tools(): IMcpTool[] {
    return [
      ...this.editor.tools(),
      this.checkCodeTool(),
      this.buildDraftTool(),
      this.releaseCodeTool(),
      this.readPackageTool(),
      this.callActionTool(),
    ];
  }

  private checkCodeTool(): IMcpTool {
    return {
      name: 'check_code',
      title: 'Check that the code builds',
      description: 'Builds the latest snapshot of the site\'s palette exactly as a release would — its packages installed, its types checked, its tiles built — and keeps nothing. Answers ok, or where the build stopped (install, typecheck, build) and what it said: a type error names its file and line.',
      inputSchema: codeSchema({ site: CODE_SITE_PROP }, ['site']),
      annotations: { readOnlyHint: true },
      call: async (args) => {
        const { status, answer } = await this.palette.onPalette(parseCodeSiteArg(args), 'check', {});
        return status === 422 ? { ok: false, stage: answer.stage, output: answer.output, times: answer.times } : answer;
      },
    };
  }

  private buildDraftTool(): IMcpTool {
    return {
      name: 'build_draft',
      title: 'Build a draft',
      description: 'Builds the latest snapshot as a DRAFT of the site\'s palette into a named channel: built as a release would be, at the version the next release will take, but kept apart from the palette\'s versions — the site does not change and no version is spent. Say in `note` what it is for, in a few words: the person picks drafts by it. A look at any page with blocks taken from it: look_at_page with `override`; `look` is a link to give the person — it works for anybody who has it, for a week, no sign-in, and its corner menu switches drafts (share_preview with `override` makes one for another page). Run check_code first.',
      inputSchema: codeSchema({
        site: CODE_SITE_PROP,
        note: { type: 'string', maxLength: 140, description: 'what this draft is for, a few words: "green booking title"' },
        channel: { type: 'string', maxLength: 48, description: 'optional draft channel slug (defaults to agent-<user>)' },
      }, ['site']),
      call: (args) => this.buildDraft(args),
    };
  }

  private async buildDraft(args: TCodeArgs): Promise<unknown> {
    const site = parseCodeSiteArg(args);
    const body: Record<string, string> = {};
    if (typeof args.note === 'string' && args.note.trim()) body.note = args.note.trim().slice(0, 140);
    if (typeof args.channel === 'string' && args.channel.trim()) body.channel = args.channel.trim().slice(0, 48);
    const { status, answer } = await this.palette.onPalette(site, 'draft', body);
    if (status === 422) {
      return { ok: false, stage: answer.stage, output: answer.output, times: answer.times };
    }
    const draft = answer.draft as {
      id?: unknown;
      channel?: unknown;
      revision?: unknown;
      version?: unknown;
      blocks?: unknown;
    } | undefined;
    if (typeof draft?.id !== 'string' || !draft.id) {
      return { ok: false, ...(answer.refused ? { refused: answer.refused } : { answer }) };
    }
    const override = `${await this.palette.brandOf(site)}:${draft.id}`;
    return {
      ok: true,
      draft: draft.id,
      channel: draft.channel,
      revision: draft.revision,
      version: draft.version,
      blocks: draft.blocks,
      override,
      ...(typeof answer.look === 'string' ? { look: answer.look } : {}),
      ...(Array.isArray(answer.evicted) && answer.evicted.length ? { evicted: answer.evicted } : {}),
    };
  }

  private releaseCodeTool(): IMcpTool {
    return {
      name: 'release_code',
      title: 'Release the code',
      description: 'Builds the latest snapshot and releases it as the next version of the site\'s palette — its blocks appear in list_blocks at that version. A page keeps the version it names: change its blocks with edit_draft (op "reference") to take the new one. Run check_code first.',
      inputSchema: codeSchema({ site: CODE_SITE_PROP }, ['site']),
      call: async (args) => {
        const { status, answer } = await this.palette.onPalette(parseCodeSiteArg(args), 'release', {});
        if (status === 422) {
          return { ok: false, stage: answer.stage, output: answer.output, times: answer.times };
        }
        const release = answer.release as { fresh?: unknown } | undefined;
        return {
          ok: answer.ok === true,
          version: answer.version,
          snapshot: answer.snapshot,
          released: release?.fresh ?? [],
          ...(answer.refused ? { refused: answer.refused } : {}),
        };
      },
    };
  }

  private readPackageTool(): IMcpTool {
    return {
      name: 'read_package',
      title: 'Read a package',
      description: 'A package from the npm registry — the framework\'s (@mosetta/react and its AUTHORING.md, @mosetta/server-action, @mosetta/settings), the UI kit\'s blocks (@mosetta/ui-kit-react, tiles/…), any other. A mosetta package\'s docs.md is its documentation (modules, recipes, pitfalls) — read it before the sources. At the version the site\'s palette names when `site` is given, else `version`, else the latest. Without `path`: its files and sizes; with `path`: that file\'s lines, numbered, from `from`, `lines` of them.',
      inputSchema: codeSchema({
        package: { type: 'string', description: '`@mosetta/react`, `zod`' },
        site: { ...CODE_SITE_PROP, description: 'read it at the version this site\'s palette names' },
        version: { type: 'string' },
        path: { type: 'string', description: 'a file of the package (`AUTHORING.md`, `src/hooks/useTile.tsx`)' },
        from: { type: 'integer', minimum: 1 },
        lines: { type: 'integer', minimum: 1, maximum: LINES_MAX },
      }, ['package']),
      annotations: { readOnlyHint: true, openWorldHint: true },
      call: (args) => this.readPackage(args),
    };
  }

  private async readPackage(args: TCodeArgs): Promise<unknown> {
    if (typeof args.package !== 'string' || !PACKAGE_RE.test(args.package)) {
      throw new McpToolError('package: an npm package name');
    }
    if (args.version !== undefined && (typeof args.version !== 'string' || !VERSION_RE.test(args.version))) {
      throw new McpToolError('version: X.Y.Z');
    }
    const site = typeof args.site === 'string' && args.site ? parseCodeSiteArg(args) : null;
    const version = typeof args.version === 'string' ? args.version : await this.palette.versionFor(args.package, site);
    const files = await this.palette.packageAt(args.package, version);
    if (typeof args.path !== 'string' || !args.path) {
      return {
        package: args.package,
        version,
        files: [...files]
          .map(([path, data]) => ({ path, bytes: data.byteLength }))
          .sort((left, right) => left.path.localeCompare(right.path)),
      };
    }
    const data = files.get(args.path.replace(/^\/+/, ''));
    if (!data) {
      throw new McpToolError(`${args.package}@${version} has no ${args.path} — read the package without a path for its files`);
    }
    const part = McpTextEditor.numbered(
      decoder.decode(data),
      typeof args.from === 'number' ? args.from : 1,
      typeof args.lines === 'number' ? args.lines : LINES_DEFAULT,
    );
    return {
      package: args.package,
      version,
      path: args.path,
      from: part.from,
      to: part.to,
      total: part.total,
      text: part.text,
    };
  }

  private callActionTool(): IMcpTool {
    return {
      name: 'call_action',
      title: 'Call a server action',
      description: 'Calls a server action of one of the site\'s own tiles, the way its page calls it, as the person: `tile` is the tile\'s name (its folder), `action` the action\'s name, `input` its input. At the version last released, or `version`. Answers the status and what the action answered.',
      inputSchema: codeSchema({
        site: CODE_SITE_PROP,
        tile: { type: 'string' },
        action: { type: 'string' },
        input: { type: 'object' },
        version: { type: 'string' },
      }, ['site', 'tile', 'action']),
      annotations: { openWorldHint: true },
      call: (args) => this.callAction(args),
    };
  }

  private async callAction(args: TCodeArgs): Promise<unknown> {
    const site = parseCodeSiteArg(args);
    if (typeof args.tile !== 'string' || !TILE_RE.test(args.tile)) {
      throw new McpToolError('tile: the tile\'s name, as its folder is called');
    }
    if (typeof args.action !== 'string' || !ACTION_RE.test(args.action)) {
      throw new McpToolError('action: the action\'s name');
    }
    const brand = await this.palette.brandOf(site);
    let version = typeof args.version === 'string' ? args.version : null;
    if (version !== null && !VERSION_RE.test(version)) throw new McpToolError('version: X.Y.Z');
    version ??= versionOf((await this.palette.sourcesOf(site)).files['package.json']);
    if (!version) throw new McpToolError('the palette names no version — release it first');
    const fullId = `_ns_${brand}_t_server_n_${args.tile}_v_${version.replace(/[^0-9]+/g, '_')}`;
    const res = await this.palette.reach.site(new Request(
      `https://${site}.${this.palette.reach.projectsDomain}/api/server-action/${fullId}/${args.action}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(args.input ?? {}),
      },
    ));
    const text = await res.text();
    let answer: unknown = text;
    try {
      answer = JSON.parse(text);
    } catch {
      // fallback: non-JSON action responses are returned verbatim as text
    }
    return { status: res.status, tile: fullId, answer };
  }
}

/** @deprecated Use `new McpCodeToolset(reach, caller).tools()` instead. */
export function codeTools(reach: ICodeReach, caller: IPerson): IMcpTool[] {
  return new McpCodeToolset(reach, caller).tools();
}
