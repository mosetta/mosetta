// THE CODE TOOLS an assistant writes a site's own blocks with: the site's tile palette, whose
// sources the platform keeps. Files are read by line ranges and searched, changed by exact text
// (all of a change in one snapshot, over the snapshot read), checked — built as a release builds
// them, nothing kept — and released as the next version. Beside them: the framework's packages
// read at the version the palette names (their code, their AUTHORING.md), and a server action of
// the site called the way a page calls it.
import { formatTileId, isValidPackageName, parseTileId } from '@mosetta/core/naming';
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

const TILE_RE = /^[a-zA-Z0-9][A-Za-z0-9_-]*(?:\/[a-zA-Z0-9][A-Za-z0-9_-]*)*$/;
const ACTION_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const decoder = new TextDecoder();

/**
 * MCP toolset for editing and testing a site's tile palette,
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
      this.readPackageTool(),
      this.callActionTool(),
    ];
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
    if (typeof args.package !== 'string' || !isValidPackageName(args.package)) {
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
    if (typeof args.tile !== 'string' || !TILE_RE.test(args.tile) || args.tile.split('/').some((s) => s === '.' || s === '..')) {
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
    const fullId = formatTileId({ pkg: brand, version, tile: args.tile, facet: 'server' });
    if (!parseTileId(fullId)) throw new McpToolError('tile: invalid server module address');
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
