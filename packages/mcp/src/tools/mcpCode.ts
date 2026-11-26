// THE CODE TOOLS an assistant writes a site's own blocks with: the site's tile palette, whose
// sources the platform keeps. Files are read by line ranges and searched, changed by exact text
// (all of a change in one snapshot, over the snapshot read), checked — built as a release builds
// them, nothing kept — and released as the next version. Beside them: the framework's packages
// read at the version the palette names (their code, their AUTHORING.md), and a server action of
// the site called the way a page calls it.
//
// The tools hold no right of their own: every call goes to the API's routes, or the site's host,
// with the person's own token — the palette's publishers are the project's members.
import { gunzip, parseTar } from '@mosetta/tar';
import type { IMembership, IPerson, IUserRef } from '@mosetta/tenancy';
import { versionOf } from '@mosetta/host-platform/palettes';
import { McpToolError } from '../protocol/mcp';
import type { IMcpTool } from '../protocol/mcp';

/** how the code tools reach what they work on */
export interface ICodeReach {
  /** the domain shared sites live under: a site is `<site>.<domain>` */
  readonly projectsDomain: string;
  /** the person's sites */
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  /** a request to the API's own routes (`/v1/palettes/…`) — the person's token is added here */
  api(request: Request): Promise<Response>;
  /** a request to a site's host */
  site(request: Request): Promise<Response>;
  /** the npm registry packages are read from (`https://registry.npmjs.org`) */
  readonly registry: string;
  /** reaches the registry; absent — the global fetch */
  readonly fetch?: typeof fetch;
}

/** the code tools by name — a message of the person's that has the assistant write code may take more steps */
export const CODE_TOOL_NAMES: ReadonlySet<string> = new Set(['read_code', 'search_code', 'edit_code', 'check_code', 'build_draft', 'release_code', 'read_package', 'call_action']);

/** where packages are read from when the installation names no registry of its own */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

export const CODE_INSTRUCTIONS = `A site may have blocks of its own: its TILE PALETTE, whose sources the platform keeps. Write and change them with the code tools; the framework's guide comes first — read_package {"package":"@mosetta/react","path":"AUTHORING.md"} — and the UI kit's blocks (read_package "@mosetta/ui-kit-react", tiles/…) show how a real block is written. A package's docs.md (read_package {"package":"@mosetta/react","path":"docs.md"}) is its documentation: every module with how it works, recipes and pitfalls — read it before its sources. Document a tile you write the same way: a /** @doc Title */ comment at the top of its component side (AUTHORING.md, "Documenting a tile").

The loop: read_code (no files: the list; files with ranges: the lines, numbered) → edit_code (exact-text edits, whole files, removals — one snapshot over the one you read) → check_code until it builds (a type error comes back as its file and line) → build_draft → look at the pages with the draft's blocks (look_at_page with override) and give the person the look link → release_code (the next version) when the person is happy with it. A draft changes nothing on the site and burns no version; a look overrides blocks by name, on any page, live or a draft. Pages name a block's version: after a release, change the block on a draft page to the new version (edit_draft, op "reference") and look at the draft. call_action calls a server action of the site as the person, to try its server side. Never release what check_code did not pass.`;

const SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const TILE_RE = /^[a-z][A-Za-z0-9]*$/;
const ACTION_RE = /^[A-Za-z][A-Za-z0-9]*$/;

/** how much of a file one read gives at most, by default and at all */
const LINES_DEFAULT = 400;
const LINES_MAX = 2000;
/** how much text one read gives at most, all files together */
const READ_CHARS_MAX = 120_000;
const MATCHES_MAX = 100;
const MATCH_LINE_MAX = 240;
/** the package archives kept between calls (a package at a version never changes) */
const PACKAGES_KEPT = 16;
/** the most a package archive may weigh */
const PACKAGE_MAX = 8 * 1024 * 1024;

const schema = (properties: Record<string, unknown>, required: readonly string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const SITE = { type: 'string', description: 'the site, as list_sites names it' };

interface ISources {
  readonly snapshot: number | null;
  readonly files: Readonly<Record<string, string>>;
}

/** lines `from`… of `text`, `lines` of them, numbered as an editor numbers them */
export function numbered(text: string, from = 1, lines = LINES_DEFAULT): { text: string; from: number; to: number; total: number } {
  const all = text.split('\n');
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  const start = Math.max(1, Math.floor(from));
  const end = Math.min(all.length, start + Math.max(1, Math.min(LINES_MAX, Math.floor(lines))) - 1);
  const width = String(end).length;
  const shown = all.slice(start - 1, end).map((line, i) => `${String(start + i).padStart(width)}\t${line}`);
  return { text: shown.join('\n'), from: start, to: end, total: all.length };
}

export interface ITextEdit {
  readonly path: string;
  readonly old: string;
  readonly new: string;
  readonly all?: boolean;
}

/**
 * The files with `edits` applied in order, each over the file as the edits before it left it: an
 * edit's `old` text must be found — once, unless `all` — or nothing is changed and the edit is
 * named. Returns the files that changed.
 */
export function applyTextEdits(files: Readonly<Record<string, string>>, edits: readonly ITextEdit[]): Record<string, string> {
  const changed: Record<string, string> = {};
  edits.forEach((edit, i) => {
    const at = `edits[${i}] (${edit.path})`;
    const current = changed[edit.path] ?? files[edit.path];
    if (current === undefined) throw new McpToolError(`${at}: no such file — write it whole with "write"`);
    if (!edit.old) throw new McpToolError(`${at}: "old" is the exact text to change, never empty`);
    if (edit.old === edit.new) throw new McpToolError(`${at}: "old" and "new" are the same`);
    const count = current.split(edit.old).length - 1;
    if (count === 0) throw new McpToolError(`${at}: "old" is not in the file — read it again and copy the text exactly, spaces and line breaks included`);
    if (count > 1 && !edit.all) throw new McpToolError(`${at}: "old" occurs ${count} times — give more of the text around it, or "all": true`);
    changed[edit.path] = edit.all ? current.split(edit.old).join(edit.new) : current.replace(edit.old, () => edit.new);
  });
  return changed;
}

/** `pattern` as a regular expression over every line of `files` — where it matches */
export function searchFiles(files: Readonly<Record<string, string>>, pattern: string, { path = '', ignoreCase = false } = {}): { matches: string[]; more: number } {
  let re: RegExp;
  try {
    re = new RegExp(pattern, ignoreCase ? 'i' : '');
  } catch (e) {
    throw new McpToolError(`pattern: not a regular expression (${String((e as Error).message)})`);
  }
  const matches: string[] = [];
  let more = 0;
  for (const [file, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (path && !file.startsWith(path)) continue;
    text.split('\n').forEach((line, i) => {
      if (!re.test(line)) return;
      if (matches.length >= MATCHES_MAX) {
        more += 1;
        return;
      }
      matches.push(`${file}:${i + 1}: ${line.length > MATCH_LINE_MAX ? `${line.slice(0, MATCH_LINE_MAX)}…` : line}`);
    });
  }
  return { matches, more };
}

/** a package archive (an npm tarball) as its files, the `package/` folder taken off */
export async function packageFiles(tarball: Uint8Array): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const entry of parseTar(await gunzip(tarball)) as { name: string; data: Uint8Array }[]) {
    const name = entry.name.replace(/^[^/]+\//, '');
    if (name) files.set(name, entry.data);
  }
  return files;
}

const kept = new Map<string, Promise<Map<string, Uint8Array>>>();

const decoder = new TextDecoder();

export function codeTools(reach: ICodeReach, caller: IPerson): IMcpTool[] {
  const fetchImpl = reach.fetch ?? ((input: RequestInfo, init?: RequestInit) => fetch(input, init));

  function siteArg(args: Readonly<Record<string, unknown>>): string {
    if (typeof args.site !== 'string' || !SITE_RE.test(args.site)) throw new McpToolError('site: a site as list_sites names it');
    return args.site;
  }

  /** the site's palette: its brand is the site's namespace */
  async function brandOf(site: string): Promise<string> {
    const membership = (await reach.sitesOf(caller)).find((m) => m.project.subdomain === site);
    if (!membership) throw new McpToolError(`${caller.login} has no site ${site}`);
    return membership.project.namespace;
  }

  /** a call to the API's palette routes — its answer, or a failure the model can read */
  async function onPalette(site: string, what: 'sources' | 'check' | 'release' | 'draft', body?: unknown): Promise<{ status: number; answer: Record<string, unknown> }> {
    const brand = await brandOf(site);
    const res = await reach.api(new Request(`https://api.invalid/v1/palettes/${brand}/${what}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const text = await res.text();
    let answer: Record<string, unknown>;
    try {
      answer = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new McpToolError(`the platform answered ${res.status}: ${text.slice(0, 300)}`);
    }
    const error = answer.error as { code?: string; message?: string } | undefined;
    if (error && res.status !== 422) throw new McpToolError(`${error.code ?? res.status}: ${error.message ?? what}`);
    return { status: res.status, answer };
  }

  async function sourcesOf(site: string): Promise<ISources> {
    const { answer } = await onPalette(site, 'sources');
    return { snapshot: typeof answer.snapshot === 'number' ? answer.snapshot : null, files: (answer.files ?? {}) as Record<string, string> };
  }

  /** a package at a version: its files, read once */
  async function packageAt(name: string, version: string): Promise<Map<string, Uint8Array>> {
    const key = `${name}@${version}`;
    let held = kept.get(key);
    if (!held) {
      held = (async () => {
        const meta = await fetchImpl(`${reach.registry.replace(/\/+$/, '')}/${name.replace('/', '%2f')}/${version}`);
        if (!meta.ok) throw new McpToolError(`${key} is not in the registry (${meta.status})`);
        const tarball = ((await meta.json()) as { dist?: { tarball?: string } }).dist?.tarball;
        if (!tarball) throw new McpToolError(`${key}: the registry names no archive`);
        const res = await fetchImpl(tarball);
        if (!res.ok) throw new McpToolError(`${key}: its archive answered ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > PACKAGE_MAX) throw new McpToolError(`${key} weighs more than ${PACKAGE_MAX / 1048576} MB`);
        return packageFiles(bytes);
      })();
      held.catch(() => kept.delete(key));
      kept.set(key, held);
      if (kept.size > PACKAGES_KEPT) kept.delete(kept.keys().next().value!);
    }
    return held;
  }

  /** the version of `name` the site's palette names, or the registry's latest */
  async function versionFor(name: string, site: string | null): Promise<string> {
    if (site) {
      const { files } = await sourcesOf(site);
      const pkg = JSON.parse(files['package.json'] ?? '{}') as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const named = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
      if (named && VERSION_RE.test(named)) return named;
    }
    const res = await fetchImpl(`${reach.registry.replace(/\/+$/, '')}/${name.replace('/', '%2f')}`);
    if (!res.ok) throw new McpToolError(`${name} is not in the registry (${res.status})`);
    const latest = ((await res.json()) as { 'dist-tags'?: { latest?: string } })['dist-tags']?.latest;
    if (!latest) throw new McpToolError(`${name}: the registry names no latest version`);
    return latest;
  }

  const readCode: IMcpTool = {
    name: 'read_code',
    title: 'Read the site\'s code',
    description: 'The site\'s own tile palette, as the platform keeps it. Without `files`: every file with its size and line count, and the snapshot the next edit_code names. With `files`: those files\' lines, numbered — each from `from` (default 1), `lines` of them (default 400); several files in one call.',
    inputSchema: schema({
      site: SITE,
      files: {
        type: 'array',
        maxItems: 50,
        items: schema({ path: { type: 'string' }, from: { type: 'integer', minimum: 1 }, lines: { type: 'integer', minimum: 1, maximum: LINES_MAX } }, ['path']),
        description: 'the files to read, by path, each with an optional range',
      },
    }, ['site']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const { snapshot, files } = await sourcesOf(site);
      const asked = Array.isArray(args.files) ? args.files as { path?: unknown; from?: unknown; lines?: unknown }[] : [];
      const head = snapshot === null ? { snapshot: null, note: 'no sources yet — these are a new palette\'s files; the first edit_code names base null' } : { snapshot };
      if (!asked.length) {
        return {
          ...head,
          files: Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text).byteLength, lines: numbered(text, 1, 1).total })),
        };
      }
      let budget = READ_CHARS_MAX;
      const read = asked.map((file) => {
        const path = typeof file.path === 'string' ? file.path : '';
        const text = files[path];
        if (text === undefined) return { path, missing: true };
        const part = numbered(text, typeof file.from === 'number' ? file.from : 1, typeof file.lines === 'number' ? file.lines : LINES_DEFAULT);
        if (part.text.length > budget) return { path, from: part.from, total: part.total, skipped: 'past the most one read gives — read it in another call' };
        budget -= part.text.length;
        return { path, from: part.from, to: part.to, total: part.total, text: part.text };
      });
      return { ...head, files: read };
    },
  };

  const searchCode: IMcpTool = {
    name: 'search_code',
    title: 'Search the site\'s code',
    description: 'Every line of the site\'s palette a regular expression matches, as `file:line: text` — at most 100. `path` narrows it to files under a folder (`tiles/booking/`).',
    inputSchema: schema({ site: SITE, pattern: { type: 'string', description: 'a JavaScript regular expression' }, path: { type: 'string' }, ignoreCase: { type: 'boolean' } }, ['site', 'pattern']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      if (typeof args.pattern !== 'string' || !args.pattern) throw new McpToolError('pattern: a regular expression');
      const { snapshot, files } = await sourcesOf(site);
      const found = searchFiles(files, args.pattern, { path: typeof args.path === 'string' ? args.path : '', ignoreCase: args.ignoreCase === true });
      return { snapshot, matches: found.matches, ...(found.more ? { more: found.more } : {}) };
    },
  };

  const editCode: IMcpTool = {
    name: 'edit_code',
    title: 'Change the site\'s code',
    description: [
      'Changes the site\'s palette in ONE new snapshot over `base` — the snapshot read (null while there are no sources yet): all of it, or nothing.',
      '`edits`: [{path, old, new, all?}] — `old` is exact text of the file (copy it from read_code without the line numbers), found once unless `all`; edits apply in order.',
      '`write`: {path: text} — whole files, new or replaced (short files, new ones). `remove`: [path].',
      'Refused when somebody changed the sources after `base` — read them again.',
    ].join(' '),
    inputSchema: schema({
      site: SITE,
      base: { type: ['integer', 'null'], description: 'the snapshot read_code gave; null for the first change' },
      edits: { type: 'array', maxItems: 100, items: schema({ path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' }, all: { type: 'boolean' } }, ['path', 'old', 'new']) },
      write: { type: 'object', additionalProperties: { type: 'string' }, description: 'whole files by path' },
      remove: { type: 'array', items: { type: 'string' } },
    }, ['site', 'base']),
    async call(args) {
      const site = siteArg(args);
      if (!(args.base === null || Number.isInteger(args.base))) throw new McpToolError('base: the snapshot read_code gave, or null');
      const edits = Array.isArray(args.edits) ? args.edits as ITextEdit[] : [];
      const write = args.write && typeof args.write === 'object' && !Array.isArray(args.write) ? args.write as Record<string, string> : {};
      const remove = Array.isArray(args.remove) ? args.remove.filter((p): p is string => typeof p === 'string') : [];
      if (!edits.length && !Object.keys(write).length && !remove.length) throw new McpToolError('nothing to change: give edits, write or remove');
      const { snapshot, files } = await sourcesOf(site);
      if (snapshot !== args.base) throw new McpToolError(`the sources are at ${snapshot ?? 'nothing yet'}, not ${String(args.base)} — read them again`);
      const both = edits.find((e) => write[e.path] !== undefined);
      if (both) throw new McpToolError(`${both.path}: both written whole and edited — do one`);
      const changed = { ...applyTextEdits(files, edits), ...write };
      const { answer } = await onPalette(site, 'sources', { base: args.base, write: changed, remove });
      return { snapshot: answer.snapshot, base: answer.base, changed: Object.keys(changed), ...(remove.length ? { removed: remove } : {}) };
    },
  };

  const checkCode: IMcpTool = {
    name: 'check_code',
    title: 'Check that the code builds',
    description: 'Builds the latest snapshot of the site\'s palette exactly as a release would — its packages installed, its types checked, its tiles built — and keeps nothing. Answers ok, or where the build stopped (install, typecheck, build) and what it said: a type error names its file and line.',
    inputSchema: schema({ site: SITE }, ['site']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const { status, answer } = await onPalette(siteArg(args), 'check', {});
      return status === 422 ? { ok: false, stage: answer.stage, output: answer.output, times: answer.times } : answer;
    },
  };

  const releaseCode: IMcpTool = {
    name: 'release_code',
    title: 'Release the code',
    description: 'Builds the latest snapshot and releases it as the next version of the site\'s palette — its blocks appear in list_blocks at that version. A page keeps the version it names: change its blocks with edit_draft (op "reference") to take the new one. Run check_code first.',
    inputSchema: schema({ site: SITE }, ['site']),
    async call(args) {
      const { status, answer } = await onPalette(siteArg(args), 'release', {});
      if (status === 422) return { ok: false, stage: answer.stage, output: answer.output, times: answer.times };
      const release = answer.release as { fresh?: unknown } | undefined;
      return { ok: answer.ok === true, version: answer.version, snapshot: answer.snapshot, released: release?.fresh ?? [], ...(answer.refused ? { refused: answer.refused } : {}) };
    },
  };

  const buildDraft: IMcpTool = {
    name: 'build_draft',
    title: 'Build a draft',
    description: 'Builds the latest snapshot as a DRAFT of the site\'s palette into a named channel: built as a release would be, at the version the next release will take, but kept apart from the palette\'s versions — the site does not change and no version is spent. Say in `note` what it is for, in a few words: the person picks drafts by it. A look at any page with blocks taken from it: look_at_page with `override`; `look` is a link to give the person — it works for anybody who has it, for a week, no sign-in, and its corner menu switches drafts (share_preview with `override` makes one for another page). Run check_code first.',
    inputSchema: schema({
      site: SITE,
      note: { type: 'string', maxLength: 140, description: 'what this draft is for, a few words: "green booking title"' },
      channel: { type: 'string', maxLength: 48, description: 'optional draft channel slug (defaults to agent-<user>)' },
    }, ['site']),
    async call(args) {
      const site = siteArg(args);
      const body: Record<string, string> = {};
      if (typeof args.note === 'string' && args.note.trim()) body.note = args.note.trim().slice(0, 140);
      if (typeof args.channel === 'string' && args.channel.trim()) body.channel = args.channel.trim().slice(0, 48);
      const { status, answer } = await onPalette(site, 'draft', body);
      if (status === 422) return { ok: false, stage: answer.stage, output: answer.output, times: answer.times };
      const draft = answer.draft as { id?: unknown; channel?: unknown; revision?: unknown; version?: unknown; blocks?: unknown } | undefined;
      if (typeof draft?.id !== 'string' || !draft.id) return { ok: false, ...(answer.refused ? { refused: answer.refused } : { answer }) };
      const override = `${await brandOf(site)}:${draft.id}`;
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
    },
  };

  const readPackage: IMcpTool = {
    name: 'read_package',
    title: 'Read a package',
    description: 'A package from the npm registry — the framework\'s (@mosetta/react and its AUTHORING.md, @mosetta/server-action, @mosetta/settings), the UI kit\'s blocks (@mosetta/ui-kit-react, tiles/…), any other. A mosetta package\'s docs.md is its documentation (modules, recipes, pitfalls) — read it before the sources. At the version the site\'s palette names when `site` is given, else `version`, else the latest. Without `path`: its files and sizes; with `path`: that file\'s lines, numbered, from `from`, `lines` of them.',
    inputSchema: schema({
      package: { type: 'string', description: '`@mosetta/react`, `zod`' },
      site: { ...SITE, description: 'read it at the version this site\'s palette names' },
      version: { type: 'string' },
      path: { type: 'string', description: 'a file of the package (`AUTHORING.md`, `src/hooks/useTile.tsx`)' },
      from: { type: 'integer', minimum: 1 },
      lines: { type: 'integer', minimum: 1, maximum: LINES_MAX },
    }, ['package']),
    annotations: { readOnlyHint: true, openWorldHint: true },
    async call(args) {
      if (typeof args.package !== 'string' || !PACKAGE_RE.test(args.package)) throw new McpToolError('package: an npm package name');
      if (args.version !== undefined && (typeof args.version !== 'string' || !VERSION_RE.test(args.version))) throw new McpToolError('version: X.Y.Z');
      const site = typeof args.site === 'string' && args.site ? siteArg(args) : null;
      const version = typeof args.version === 'string' ? args.version : await versionFor(args.package, site);
      const files = await packageAt(args.package, version);
      if (typeof args.path !== 'string' || !args.path) {
        return { package: args.package, version, files: [...files].map(([path, data]) => ({ path, bytes: data.byteLength })).sort((a, b) => a.path.localeCompare(b.path)) };
      }
      const data = files.get(args.path.replace(/^\/+/, ''));
      if (!data) throw new McpToolError(`${args.package}@${version} has no ${args.path} — read the package without a path for its files`);
      const part = numbered(decoder.decode(data), typeof args.from === 'number' ? args.from : 1, typeof args.lines === 'number' ? args.lines : LINES_DEFAULT);
      return { package: args.package, version, path: args.path, from: part.from, to: part.to, total: part.total, text: part.text };
    },
  };

  const callAction: IMcpTool = {
    name: 'call_action',
    title: 'Call a server action',
    description: 'Calls a server action of one of the site\'s own tiles, the way its page calls it, as the person: `tile` is the tile\'s name (its folder), `action` the action\'s name, `input` its input. At the version last released, or `version`. Answers the status and what the action answered.',
    inputSchema: schema({
      site: SITE,
      tile: { type: 'string' },
      action: { type: 'string' },
      input: { type: 'object' },
      version: { type: 'string' },
    }, ['site', 'tile', 'action']),
    annotations: { openWorldHint: true },
    async call(args) {
      const site = siteArg(args);
      if (typeof args.tile !== 'string' || !TILE_RE.test(args.tile)) throw new McpToolError('tile: the tile\'s name, as its folder is called');
      if (typeof args.action !== 'string' || !ACTION_RE.test(args.action)) throw new McpToolError('action: the action\'s name');
      const brand = await brandOf(site);
      let version = typeof args.version === 'string' ? args.version : null;
      if (version !== null && !VERSION_RE.test(version)) throw new McpToolError('version: X.Y.Z');
      version ??= versionOf((await sourcesOf(site)).files['package.json']);
      if (!version) throw new McpToolError('the palette names no version — release it first');
      const fullId = `_ns_${brand}_t_server_n_${args.tile}_v_${version.replace(/[^0-9]+/g, '_')}`;
      const res = await reach.site(new Request(`https://${site}.${reach.projectsDomain}/api/server-action/${fullId}/${args.action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(args.input ?? {}),
      }));
      const text = await res.text();
      let answer: unknown = text;
      try {
        answer = JSON.parse(text);
      } catch { /* not JSON: said as text */ }
      return { status: res.status, tile: fullId, answer };
    },
  };

  return [readCode, searchCode, editCode, checkCode, buildDraft, releaseCode, readPackage, callAction];
}
