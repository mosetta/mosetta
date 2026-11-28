import type { IMembership, IPerson, IUserRef } from '@mosetta/tenancy';
import { McpToolError } from '../errors';
import { McpTextEditor } from './mcpTextEditor';

/** How the code tools reach what they work on. */
export interface ICodeReach {
  /** The domain shared sites live under: a site is `<site>.<domain>`. */
  readonly projectsDomain: string;
  /** The person's sites. */
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  /** A request to the API's own routes (`/v1/palettes/…`) — the person's token is added here. */
  api(request: Request): Promise<Response>;
  /** A request to a site's host. */
  site(request: Request): Promise<Response>;
  /** The npm registry packages are read from (`https://registry.npmjs.org`). */
  readonly registry: string;
  /** Reaches the registry; absent — the global fetch. */
  readonly fetch?: typeof fetch;
}

export interface IPaletteSources {
  readonly snapshot: number | null;
  readonly files: Readonly<Record<string, string>>;
}

export type TCodeArgs = Readonly<Record<string, unknown>>;
export type TPaletteAction = 'sources' | 'check' | 'release' | 'draft';

/** The code tools by name — a message of the person's that has the assistant write code may take more steps. */
export const CODE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read_code',
  'search_code',
  'edit_code',
  'check_code',
  'build_draft',
  'release_code',
  'read_package',
  'call_action',
]);

/** Where packages are read from when the installation names no registry of its own. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

export const CODE_INSTRUCTIONS = `A site may have blocks of its own: its TILE PALETTE, whose sources the platform keeps. Write and change them with the code tools; the framework's guide comes first — read_package {"package":"@mosetta/react","path":"AUTHORING.md"} — and the UI kit's blocks (read_package "@mosetta/ui-kit-react", tiles/…) show how a real block is written. A package's docs.md (read_package {"package":"@mosetta/react","path":"docs.md"}) is its documentation: every module with how it works, recipes and pitfalls — read it before its sources. Document a tile you write the same way: a /** @doc Title */ comment at the top of its component side (AUTHORING.md, "Documenting a tile").

The loop: read_code (no files: the list; files with ranges: the lines, numbered) → edit_code (exact-text edits, whole files, removals — one snapshot over the one you read) → check_code until it builds (a type error comes back as its file and line) → build_draft → look at the pages with the draft's blocks (look_at_page with override) and give the person the look link → release_code (the next version) when the person is happy with it. A draft changes nothing on the site and burns no version; a look overrides blocks by name, on any page, live or a draft. Pages name a block's version: after a release, change the block on a draft page to the new version (edit_draft, op "reference") and look at the draft. call_action calls a server action of the site as the person, to try its server side. Never release what check_code did not pass.`;

export const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
export const CODE_SITE_PROP = { type: 'string', description: 'the site, as list_sites names it' };

const SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PACKAGES_KEPT = 16;
const PACKAGE_MAX = 8 * 1024 * 1024;

export function codeSchema(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  return { type: 'object', properties, required, additionalProperties: false };
}

export function parseCodeSiteArg(args: TCodeArgs): string {
  if (typeof args.site !== 'string' || !SITE_RE.test(args.site)) {
    throw new McpToolError('site: a site as list_sites names it');
  }
  return args.site;
}

/**
 * Authenticated client for a site's tile-palette API routes and the npm package registry.
 * Encapsulates brand lookup, palette API error translation, and bounded tarball caching.
 */
export class McpPaletteClient {
  private readonly fetchImpl: typeof fetch;

  private readonly packageCache = new Map<string, Promise<Map<string, Uint8Array>>>();

  constructor(
    readonly reach: ICodeReach,
    readonly caller: IPerson,
  ) {
    this.fetchImpl = reach.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  }

  async brandOf(site: string): Promise<string> {
    const membership = (await this.reach.sitesOf(this.caller)).find((entry) => entry.project.subdomain === site);
    if (!membership) throw new McpToolError(`${this.caller.login} has no site ${site}`);
    return membership.project.namespace;
  }

  async onPalette(
    site: string,
    what: TPaletteAction,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly answer: Record<string, unknown> }> {
    const brand = await this.brandOf(site);
    const res = await this.reach.api(new Request(`https://api.invalid/v1/palettes/${brand}/${what}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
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
    if (error && res.status !== 422) {
      throw new McpToolError(`${error.code ?? res.status}: ${error.message ?? what}`);
    }
    return { status: res.status, answer };
  }

  async sourcesOf(site: string): Promise<IPaletteSources> {
    const { answer } = await this.onPalette(site, 'sources');
    return {
      snapshot: typeof answer.snapshot === 'number' ? answer.snapshot : null,
      files: (answer.files ?? {}) as Record<string, string>,
    };
  }

  packageAt(name: string, version: string): Promise<Map<string, Uint8Array>> {
    const key = `${name}@${version}`;
    let held = this.packageCache.get(key);
    if (!held) {
      held = this.downloadPackage(name, version);
      void held.catch(() => {
        // fallback: evict failed archive downloads so a subsequent call retries
        this.packageCache.delete(key);
      });
      this.packageCache.set(key, held);
      if (this.packageCache.size > PACKAGES_KEPT) {
        const oldest = this.packageCache.keys().next().value;
        if (oldest !== undefined) this.packageCache.delete(oldest);
      }
    }
    return held;
  }

  async versionFor(name: string, site: string | null): Promise<string> {
    if (site) {
      const { files } = await this.sourcesOf(site);
      const pkg = JSON.parse(files['package.json'] ?? '{}') as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const named = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
      if (named && VERSION_RE.test(named)) return named;
    }
    const res = await this.fetchImpl(`${this.reach.registry.replace(/\/+$/, '')}/${name.replace('/', '%2f')}`);
    if (!res.ok) throw new McpToolError(`${name} is not in the registry (${res.status})`);
    const latest = ((await res.json()) as { 'dist-tags'?: { latest?: string } })['dist-tags']?.latest;
    if (!latest) throw new McpToolError(`${name}: the registry names no latest version`);
    return latest;
  }

  private async downloadPackage(name: string, version: string): Promise<Map<string, Uint8Array>> {
    const key = `${name}@${version}`;
    const meta = await this.fetchImpl(`${this.reach.registry.replace(/\/+$/, '')}/${name.replace('/', '%2f')}/${version}`);
    if (!meta.ok) throw new McpToolError(`${key} is not in the registry (${meta.status})`);
    const tarball = ((await meta.json()) as { dist?: { tarball?: string } }).dist?.tarball;
    if (!tarball) throw new McpToolError(`${key}: the registry names no archive`);
    const res = await this.fetchImpl(tarball);
    if (!res.ok) throw new McpToolError(`${key}: its archive answered ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > PACKAGE_MAX) {
      throw new McpToolError(`${key} weighs more than ${PACKAGE_MAX / 1048576} MB`);
    }
    return McpTextEditor.packageFiles(bytes);
  }
}
