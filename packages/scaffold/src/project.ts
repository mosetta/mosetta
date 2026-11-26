import { formatTileReference, RELEASE_VERSION_RE, validateBrandName } from './validation';
import { scaffoldCi } from './ci';
import type { TCiProvider } from './ci';

export type TProjectTemplate = 'starter' | 'blank' | 'blog';

export const PROJECT_TEMPLATES: readonly TProjectTemplate[] = ['starter', 'blank', 'blog'];

/** Generates a fresh stable palette GUID (`pal_<hex>`). */
export function generatePaletteId(unique: string = crypto.randomUUID()): string {
  return `pal_${unique.replace(/-/g, '')}`;
}

export interface IScaffoldProjectOptions {
  readonly name: string;
  readonly brand?: string;
  readonly paletteId?: string;
  readonly template?: TProjectTemplate;
  readonly version?: string;
  readonly ci?: TCiProvider | 'none';
}

const SHARED_SINGLETONS = {
  react: { singleton: true },
  'react-dom': { singleton: true },
  scheduler: { singleton: true },
  '@mosetta/di': { singleton: true },
  '@mosetta/runtime': { singleton: true },
};

function deriveBrandFromName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned;
}

function pageMetaJson(): string {
  return `${JSON.stringify({
    scopeId: 'common',
    accessVersion: 1,
    live: 1,
    versions: {
      1: 'published',
    },
  }, null, 2)}\n`;
}

function pageDocumentJson(params: {
  readonly id: string;
  readonly brand: string;
  readonly version: string;
  readonly pattern: string;
  readonly children: readonly Record<string, unknown>[];
}): string {
  return `${JSON.stringify({
    id: params.id,
    reference: formatTileReference(params.brand, 'component', 'main', params.version),
    pattern: params.pattern,
    ssr: true,
    settings: {
      versions: {
        shared: SHARED_SINGLETONS,
      },
    },
    children: params.children,
  }, null, 2)}\n`;
}

function renderPackageJson(name: string, version: string): string {
  return `${JSON.stringify({
    name,
    version,
    private: true,
    type: 'module',
    scripts: {
      dev: 'mosetta dev',
      build: 'mosetta build',
      push: 'mosetta push',
      'push:draft': 'mosetta push --draft',
      typecheck: 'tsc --noEmit',
    },
    dependencies: {
      '@mosetta/react': 'latest',
      '@mosetta/server-action': 'latest',
      '@mosetta/settings': 'latest',
      react: '^19.0.0',
      'react-dom': '^19.0.0',
    },
    devDependencies: {
      '@mosetta/cli': 'latest',
      '@mosetta/editor': 'latest',
      '@types/react': '^19.0.0',
      '@types/react-dom': '^19.0.0',
      typescript: '^5.7.0',
    },
  }, null, 2)}\n`;
}

function renderTsconfigJson(): string {
  return `${JSON.stringify({
    compilerOptions: {
      target: 'ESNext',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      strict: true,
      allowJs: true,
      noEmit: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      isolatedModules: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      lib: ['DOM', 'DOM.Iterable', 'ESNext'],
    },
    include: ['tiles/**/*.ts', 'tiles/**/*.tsx'],
  }, null, 2)}\n`;
}

function renderMosettaJson(brand: string, paletteId: string): string {
  return `${JSON.stringify({
    id: paletteId,
    type: 'library',
    brand,
    devLibraries: ['@mosetta/editor'],
  }, null, 2)}\n`;
}

function renderConfigJson(brand: string): string {
  return `${JSON.stringify({
    namespace: brand,
  }, null, 2)}\n`;
}

function renderGitignore(): string {
  return [
    'node_modules/',
    'dist/',
    '.mosetta/',
    '',
  ].join('\n');
}

function renderReadmeMd(brand: string, template: TProjectTemplate): string {
  return [
    `# ${brand}`,
    '',
    `Mosetta project created with the \`${template}\` template.`,
    '',
    '## Quick Start',
    '',
    '```bash',
    'pnpm install',
    'pnpm dev',
    '```',
    '',
    'Or start the server and open your browser automatically with `npx mosetta dev --open`.',
    '',
    '- Open `/` to view your site.',
    '- Open `/workbench` using the one-time login link printed in the terminal to edit pages and tiles visually.',
    '',
    '## Adding Tiles',
    '',
    'Generate a new portable tile from the command line:',
    '',
    '```bash',
    'npx mosetta add tile pricingCard --server',
    '```',
    '',
    'You can also create tiles from `/workbench/palettes` using **+ New tile**.',
    '',
    '## Local Secrets',
    '',
    'Store secrets locally without committing them to git:',
    '',
    '```bash',
    'printf \'%s\' "$API_KEY" | npx mosetta secret put API_KEY --local',
    '```',
    '',
    'Local secrets are saved in `.mosetta/secrets.json` (gitignored) and reloaded live without restarting `mosetta dev`.',
    '',
    '## Publishing (Mosetta Cloud or Self-Hosted VPS)',
    '',
    '1. Sign in to Mosetta Cloud, or pass `--cabinet` for a self-hosted VPS:',
    '',
    '```bash',
    'npx mosetta login',
    '# or for a self-hosted VPS:',
    'npx mosetta login --cabinet https://platform.your-domain.com',
    '```',
    '',
    '2. Create a site if you do not have one yet:',
    '',
    '```bash',
    'npx mosetta site create my-site',
    '```',
    '',
    '3. Build and upload a preview draft without spending a release version:',
    '',
    '```bash',
    'npx mosetta build && npx mosetta push --draft',
    '```',
    '',
    '4. Publish the release and sync page content:',
    '',
    '```bash',
    'npx mosetta push',
    'npx mosetta content push --publish',
    '```',
    '',
    '## Versioning & Diagnostics',
    '',
    '- Bump the version before each subsequent release:',
    '',
    '```bash',
    'npx mosetta version patch',
    '```',
    '',
    '- Verify project health, credentials, and publish target:',
    '',
    '```bash',
    'npx mosetta doctor',
    '```',
    '',
  ].join('\n');
}

function renderAgentsMd(brand: string, template: TProjectTemplate): string {
  return [
    `# ${brand} — Mosetta Project Guide`,
    '',
    `Template: \`${template}\`.`,
    '',
    '## Tile Layout',
    '',
    'Each tile lives in `tiles/<name>/` (lowerCamelCase `<name>`, matching folder and file prefix):',
    '',
    '- `tiles/<name>/<name>.component.tsx` — UI component (`defineComponentSide`, `useSettings`, `useServerAction`).',
    '- `tiles/<name>/<name>.settings.ts` — Zod settings schema (`settingsOf`, `bindable`, `z` from `@mosetta/settings`).',
    '- `tiles/<name>/<name>.server.ts` — Server action isolate (`defineServerSide`, `DiServerAction`, `ServerAction`, `DATABASE_TOKEN`).',
    '- `tiles/<name>/<name>Common.ts` — Shared types and `ServerActionToken` definitions imported by client and server.',
    '- `tiles/<name>/<name>.styles.css` — Scoped styles imported from the component.',
    '',
    '## Portable Runtime Rules',
    '',
    '`mosetta dev` enforces the portable runtime intersection shared by Cloudflare Workers and self-hosted VPS (`supabase/edge-runtime`):',
    '',
    '- Use standard Web APIs (`fetch`, `URL`, `Request`, `Response`, `crypto.subtle`, Web Streams).',
    '- Do not import `node:*`, `cloudflare:*`, or Durable Object APIs inside `tiles/`.',
    '- Access persistence and secrets strictly through DI tokens (`DATABASE_TOKEN`, `SECRETS_TOKEN`).',
    '- Declare explicit `authorize()` and Zod `createSchema()` on every `ServerAction`.',
    '',
    '## Common Commands',
    '',
    '- `mosetta add tile <name>` — Scaffold a new tile (pass `--server` for a server action facet).',
    '- `mosetta dev` — Run the local dev server with live SSR, SQLite, and `/workbench`.',
    '- `mosetta secret put <NAME> --local` — Store a local secret in `.mosetta/secrets.json` (read from stdin, reloaded live).',
    '- `mosetta login` — Sign in to Mosetta Cloud (pass `--cabinet <origin>` for a self-hosted VPS) and link `mosetta.json`.',
    '- `mosetta site create <name>` — Create a site on the connected Mosetta installation.',
    '- `mosetta build` — Build the client and server tile distribution.',
    '- `mosetta push --draft` — Upload a draft build for preview before promoting.',
    '- `mosetta push` — Publish a release build.',
    '- `mosetta content push` / `mosetta content pull` — Sync `pages/` and `prefabs/` with the remote site.',
    '- `mosetta version patch` — Bump the release version before subsequent releases.',
    '- `mosetta doctor` — Verify project health, credentials, and publish target.',
    '',
  ].join('\n');
}

function renderMainComponent(): string {
  return [
    'import { defineRootComponentSide } from \'@mosetta/react\';',
    'import { defaultReactRoot } from \'@mosetta/react/start\';',
    '',
    'export default defineRootComponentSide(defaultReactRoot);',
    '',
  ].join('\n');
}

function renderMainScript(): string {
  return [
    'import { startAndMount } from \'@mosetta/react/start\';',
    '',
    'void startAndMount();',
    '',
  ].join('\n');
}

function addStarterTemplate(files: Map<string, string>, brand: string, version: string): void {
  files.set('tiles/hero/hero.settings.ts', [
    'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
    '',
    'export interface IHeroSettings {',
    '  readonly heading: string;',
    '  readonly lead: string;',
    '  readonly ctaLabel?: string;',
    '  readonly ctaHref?: string;',
    '}',
    '',
    'export const settings = settingsOf<IHeroSettings>()(z.object({',
    '  heading: bindable(z.string().describe(\'Primary hero headline\')),',
    '  lead: bindable(z.string().describe(\'Supporting paragraph below the headline\')),',
    '  ctaLabel: bindable(z.string().describe(\'Optional button label\')).optional(),',
    '  ctaHref: z.string().describe(\'Optional link target for the call-to-action button\').optional(),',
    '}).describe(\'Full-width hero section with headline, lead text, and optional CTA\'));',
    '',
  ].join('\n'));

  files.set('tiles/hero/hero.component.tsx', [
    'import { defineComponentSide, useSettings } from \'@mosetta/react\';',
    'import type { IHeroSettings } from \'./hero.settings\';',
    'import \'./hero.styles.css\';',
    '',
    'export default defineComponentSide<IHeroSettings>({',
    '  Component() {',
    '    const { heading, lead, ctaLabel, ctaHref } = useSettings<IHeroSettings>();',
    '    return (',
    '      <header className="hero">',
    '        <h1 className="hero__heading">{heading}</h1>',
    '        <p className="hero__lead">{lead}</p>',
    '        {ctaLabel && ctaHref ? (',
    '          <a className="hero__cta"',
    '             href={ctaHref}>',
    '            {ctaLabel}',
    '          </a>',
    '        ) : null}',
    '      </header>',
    '    );',
    '  },',
    '  bindable: { heading: \'text\', lead: \'text\', ctaLabel: \'text\' },',
    '  defaultSettings() {',
    '    return {',
    `      heading: 'Welcome to ${brand}',`,
    '      lead: \'Built with portable Mosetta tiles, SSR, and SQLite server actions.\',',
    '      ctaLabel: \'Open Workbench\',',
    '      ctaHref: \'/workbench\',',
    '    };',
    '  },',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/hero/hero.styles.css', [
    '.hero {',
    '  max-width: 48rem;',
    '  margin: 0 auto 2rem;',
    '  padding: 3rem 1.5rem 2rem;',
    '  font-family: system-ui, -apple-system, sans-serif;',
    '  color: #0f172a;',
    '}',
    '',
    '.hero__heading {',
    '  margin: 0 0 0.75rem;',
    '  font-size: 2.25rem;',
    '  line-height: 1.15;',
    '}',
    '',
    '.hero__lead {',
    '  margin: 0 0 1.5rem;',
    '  font-size: 1.125rem;',
    '  color: #475569;',
    '  line-height: 1.6;',
    '}',
    '',
    '.hero__cta {',
    '  display: inline-block;',
    '  padding: 0.625rem 1.25rem;',
    '  border-radius: 0.5rem;',
    '  background: #0f172a;',
    '  color: #ffffff;',
    '  text-decoration: none;',
    '  font-weight: 500;',
    '}',
    '',
  ].join('\n'));

  files.set('tiles/counter/counterCommon.ts', [
    'import { ServerActionToken } from \'@mosetta/server-action/core\';',
    '',
    'export interface ICounterReadInput {',
    '  readonly key: string;',
    '}',
    '',
    'export interface ICounterBumpInput {',
    '  readonly key: string;',
    '  readonly step?: number;',
    '}',
    '',
    'export interface ICounterValue {',
    '  readonly key: string;',
    '  readonly count: number;',
    '}',
    '',
    'export const readCountToken = new ServerActionToken<ICounterReadInput, ICounterValue>({',
    '  actionName: \'read\',',
    '  tags: [\'counter\'],',
    '});',
    '',
    'export const bumpCountToken = new ServerActionToken<ICounterBumpInput, ICounterValue>({',
    '  actionName: \'bump\',',
    '  invalidates: [\'counter\'],',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/counter/counter.settings.ts', [
    'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
    '',
    'export interface ICounterSettings {',
    '  readonly label: string;',
    '  readonly counterKey: string;',
    '}',
    '',
    'export const settings = settingsOf<ICounterSettings>()(z.object({',
    '  label: bindable(z.string().describe(\'Label shown beside the counter value\')),',
    '  counterKey: z.string().min(1).describe(\'Database key identifying this counter\'),',
    '}).describe(\'Interactive server-backed counter persisted in SQLite\'));',
    '',
  ].join('\n'));

  files.set('tiles/counter/counter.server.ts', [
    'import {',
    '  DATABASE_TOKEN,',
    '  defineServerSide,',
    '  DiInject,',
    '  DiServerAction,',
    '  ServerAction,',
    '} from \'@mosetta/server-action/server\';',
    'import type {',
    '  ICreateSchema,',
    '  IDatabase,',
    '  IMigration,',
    '  IServerActionAccess,',
    '  IServerActionPayload,',
    '} from \'@mosetta/server-action/server\';',
    'import { bumpCountToken, readCountToken } from \'./counterCommon\';',
    'import type { ICounterBumpInput, ICounterReadInput, ICounterValue } from \'./counterCommon\';',
    '',
    'const MIGRATIONS: readonly IMigration[] = [',
    '  {',
    '    name: \'001_counters\',',
    '    sql: \'CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0)\',',
    '  },',
    '];',
    '',
    '@DiServerAction(readCountToken, { description: \'Read the current counter value\', readOnly: true })',
    'class ReadCounterAction extends ServerAction<ICounterReadInput, ICounterValue> {',
    '  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {',
    '    super();',
    '  }',
    '',
    '  authorize(_access: IServerActionAccess<ICounterReadInput>) {',
    '    return true;',
    '  }',
    '',
    '  createSchema({ builder }: ICreateSchema) {',
    '    return builder.object({ key: builder.string().min(1).max(64) });',
    '  }',
    '',
    '  async action({ input }: IServerActionPayload<ICounterReadInput>): Promise<ICounterValue> {',
    '    await this.database.migrate(MIGRATIONS);',
    '    const row = await this.database',
    '      .prepare(\'SELECT count FROM counters WHERE key = ?\')',
    '      .bind(input.key)',
    '      .first<{ count: number }>();',
    '    return { key: input.key, count: row?.count ?? 0 };',
    '  }',
    '}',
    '',
    '@DiServerAction(bumpCountToken, { description: \'Increment the counter value\' })',
    'class BumpCounterAction extends ServerAction<ICounterBumpInput, ICounterValue> {',
    '  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {',
    '    super();',
    '  }',
    '',
    '  authorize(_access: IServerActionAccess<ICounterBumpInput>) {',
    '    return true;',
    '  }',
    '',
    '  createSchema({ builder }: ICreateSchema) {',
    '    return builder.object({',
    '      key: builder.string().min(1).max(64),',
    '      step: builder.number().int().min(1).max(10).optional(),',
    '    });',
    '  }',
    '',
    '  async action({ input }: IServerActionPayload<ICounterBumpInput>): Promise<ICounterValue> {',
    '    await this.database.migrate(MIGRATIONS);',
    '    const step = input.step ?? 1;',
    '    const row = await this.database',
    '      .prepare(\'INSERT INTO counters (key, count) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET count = count + excluded.count RETURNING count\')',
    '      .bind(input.key, step)',
    '      .first<{ count: number }>();',
    '    return { key: input.key, count: row?.count ?? step };',
    '  }',
    '}',
    '',
    'export default defineServerSide({ services: [ReadCounterAction, BumpCounterAction] });',
    '',
  ].join('\n'));

  files.set('tiles/counter/counter.component.tsx', [
    'import { defineComponentSide, useSettings } from \'@mosetta/react\';',
    'import { useServerAction } from \'@mosetta/react/server-action\';',
    'import { EServerActionStart } from \'@mosetta/server-action/core\';',
    'import { bumpCountToken, readCountToken } from \'./counterCommon\';',
    'import type { ICounterSettings } from \'./counter.settings\';',
    'import \'./counter.styles.css\';',
    '',
    'export default defineComponentSide<ICounterSettings>({',
    '  Component() {',
    '    const { label, counterKey } = useSettings<ICounterSettings>();',
    '    const current = useServerAction({',
    '      token: readCountToken,',
    '      input: { key: counterKey },',
    '      start: EServerActionStart.START_FROM_SERVER,',
    '    });',
    '    const bump = useServerAction({',
    '      token: bumpCountToken,',
    '      start: EServerActionStart.START_MANUAL,',
    '    });',
    '    const value = bump.isSuccess()',
    '      ? bump.serverData.count',
    '      : current.isSuccess()',
    '        ? current.serverData.count',
    '        : 0;',
    '',
    '    return (',
    '      <section className="counter">',
    '        <div className="counter__row">',
    '          <span className="counter__label">{label}</span>',
    '          <strong className="counter__value">{current.isLoading() ? \'...\' : value}</strong>',
    '          <button type="button"',
    '                  className="counter__button"',
    '                  disabled={bump.isLoading()}',
    '                  onClick={() => bump.start?.({ key: counterKey, step: 1 })}>',
    '            {bump.isLoading() ? \'Saving...\' : \'+1\'}',
    '          </button>',
    '        </div>',
    '      </section>',
    '    );',
    '  },',
    '  bindable: { label: \'text\' },',
    '  defaultSettings() {',
    '    return { label: \'Visits\', counterKey: \'home\' };',
    '  },',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/counter/counter.styles.css', [
    '.counter {',
    '  max-width: 48rem;',
    '  margin: 0 auto;',
    '  padding: 0 1.5rem;',
    '  font-family: system-ui, -apple-system, sans-serif;',
    '}',
    '',
    '.counter__row {',
    '  display: inline-flex;',
    '  align-items: center;',
    '  gap: 0.75rem;',
    '  padding: 0.75rem 1rem;',
    '  border: 1px solid #e2e8f0;',
    '  border-radius: 0.75rem;',
    '  background: #f8fafc;',
    '}',
    '',
    '.counter__label {',
    '  color: #475569;',
    '}',
    '',
    '.counter__value {',
    '  min-width: 2rem;',
    '  text-align: center;',
    '  color: #0f172a;',
    '}',
    '',
    '.counter__button {',
    '  padding: 0.375rem 0.75rem;',
    '  border: 0;',
    '  border-radius: 0.375rem;',
    '  background: #0f172a;',
    '  color: #ffffff;',
    '  font: inherit;',
    '  cursor: pointer;',
    '}',
    '',
  ].join('\n'));

  files.set('pages/home/page.json', pageMetaJson());
  files.set('pages/home/versions/1.json', pageDocumentJson({
    id: 'home',
    brand,
    version,
    pattern: '/',
    children: [
      {
        id: 'hero-1',
        reference: formatTileReference(brand, 'component', 'hero', version),
        settings: {
          heading: `Welcome to ${brand}`,
          lead: 'Built with portable Mosetta tiles, SSR, and SQLite server actions.',
          ctaLabel: 'Open Workbench',
          ctaHref: '/workbench',
        },
        children: [],
      },
      {
        id: 'counter-1',
        reference: formatTileReference(brand, 'component', 'counter', version),
        settings: {
          label: 'Clicks',
          counterKey: 'home',
        },
        children: [],
      },
    ],
  }));
}

function addBlankTemplate(files: Map<string, string>, brand: string, version: string): void {
  files.set('tiles/welcome/welcome.component.tsx', [
    'import { defineComponentSide } from \'@mosetta/react\';',
    'import \'./welcome.styles.css\';',
    '',
    'export default defineComponentSide<Record<string, never>>({',
    '  Component() {',
    '    return (',
    '      <main className="welcome">',
    `        <h1 className="welcome__title">${brand}</h1>`,
    '        <p className="welcome__copy">',
    '          Open <a href="/workbench">/workbench</a> to compose pages or run{' + ' ' + '}',
    '          <code>mosetta add tile myTile</code> to generate your first tile.',
    '        </p>',
    '      </main>',
    '    );',
    '  },',
    '  defaultSettings() {',
    '    return {};',
    '  },',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/welcome/welcome.styles.css', [
    '.welcome {',
    '  max-width: 40rem;',
    '  margin: 4rem auto;',
    '  padding: 2rem;',
    '  border: 1px solid #e2e8f0;',
    '  border-radius: 0.75rem;',
    '  font-family: system-ui, -apple-system, sans-serif;',
    '  color: #0f172a;',
    '}',
    '',
    '.welcome__title {',
    '  margin: 0 0 0.75rem;',
    '  font-size: 1.75rem;',
    '}',
    '',
    '.welcome__copy {',
    '  margin: 0;',
    '  color: #475569;',
    '  line-height: 1.6;',
    '}',
    '',
  ].join('\n'));

  files.set('pages/home/page.json', pageMetaJson());
  files.set('pages/home/versions/1.json', pageDocumentJson({
    id: 'home',
    brand,
    version,
    pattern: '/',
    children: [
      {
        id: 'welcome-1',
        reference: formatTileReference(brand, 'component', 'welcome', version),
        settings: {},
        children: [],
      },
    ],
  }));
}

function addBlogTemplate(files: Map<string, string>, brand: string, version: string): void {
  files.set('tiles/postHeader/postHeader.settings.ts', [
    'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
    '',
    'export interface IPostHeaderSettings {',
    '  readonly blogTitle: string;',
    '  readonly tagline?: string;',
    '}',
    '',
    'export const settings = settingsOf<IPostHeaderSettings>()(z.object({',
    '  blogTitle: bindable(z.string().describe(\'Blog masthead title\')),',
    '  tagline: bindable(z.string().describe(\'Optional short tagline below the masthead\')).optional(),',
    '}).describe(\'Blog masthead shown on the index and post pages\'));',
    '',
  ].join('\n'));

  files.set('tiles/postHeader/postHeader.component.tsx', [
    'import { defineComponentSide, Link, useRouteParam, useSettings } from \'@mosetta/react\';',
    'import type { IPostHeaderSettings } from \'./postHeader.settings\';',
    'import \'./postHeader.styles.css\';',
    '',
    'export default defineComponentSide<IPostHeaderSettings>({',
    '  Component() {',
    '    const { blogTitle, tagline } = useSettings<IPostHeaderSettings>();',
    '    const slug = useRouteParam(\'slug\');',
    '    return (',
    '      <header className="post-header">',
    '        <div className="post-header__bar">',
    '          <Link href="/"',
    '                className="post-header__brand">',
    '            {blogTitle}',
    '          </Link>',
    '          {slug ? <span className="post-header__slug">/post/{slug}</span> : null}',
    '        </div>',
    '        {tagline ? <p className="post-header__tagline">{tagline}</p> : null}',
    '      </header>',
    '    );',
    '  },',
    '  bindable: { blogTitle: \'text\', tagline: \'text\' },',
    '  defaultSettings() {',
    `    return { blogTitle: '${brand} Blog', tagline: 'Notes and release updates.' };`,
    '  },',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/postHeader/postHeader.styles.css', [
    '.post-header {',
    '  max-width: 48rem;',
    '  margin: 0 auto 2rem;',
    '  padding: 2rem 1.5rem 1rem;',
    '  border-bottom: 1px solid #e2e8f0;',
    '  font-family: system-ui, -apple-system, sans-serif;',
    '}',
    '',
    '.post-header__bar {',
    '  display: flex;',
    '  align-items: baseline;',
    '  gap: 0.75rem;',
    '}',
    '',
    '.post-header__brand {',
    '  font-size: 1.5rem;',
    '  font-weight: 700;',
    '  color: #0f172a;',
    '  text-decoration: none;',
    '}',
    '',
    '.post-header__slug {',
    '  color: #64748b;',
    '  font-size: 0.875rem;',
    '}',
    '',
    '.post-header__tagline {',
    '  margin: 0.5rem 0 0;',
    '  color: #475569;',
    '}',
    '',
  ].join('\n'));

  files.set('tiles/postList/postListCommon.ts', [
    'import { ServerActionToken } from \'@mosetta/server-action/core\';',
    '',
    'export interface IBlogPost {',
    '  readonly slug: string;',
    '  readonly title: string;',
    '  readonly summary: string;',
    '  readonly body: string;',
    '  readonly publishedAt: string;',
    '}',
    '',
    'export interface IListPostsInput {',
    '  readonly limit: number;',
    '  readonly slug?: string;',
    '}',
    '',
    'export interface IListPostsOutput {',
    '  readonly posts: readonly IBlogPost[];',
    '}',
    '',
    'export const listPostsToken = new ServerActionToken<IListPostsInput, IListPostsOutput>({',
    '  actionName: \'list\',',
    '  tags: [\'posts\'],',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/postList/postList.settings.ts', [
    'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
    '',
    'export interface IPostListSettings {',
    '  readonly heading: string;',
    '  readonly limit: number;',
    '}',
    '',
    'export const settings = settingsOf<IPostListSettings>()(z.object({',
    '  heading: bindable(z.string().describe(\'Section heading above the list of posts\')),',
    '  limit: z.number().int().min(1).max(50).describe(\'Maximum number of posts to load\'),',
    '}).describe(\'SQLite-backed list and detail reader for blog posts\'));',
    '',
  ].join('\n'));

  files.set('tiles/postList/postList.server.ts', [
    'import {',
    '  DATABASE_TOKEN,',
    '  defineServerSide,',
    '  DiInject,',
    '  DiServerAction,',
    '  ServerAction,',
    '} from \'@mosetta/server-action/server\';',
    'import type {',
    '  ICreateSchema,',
    '  IDatabase,',
    '  IMigration,',
    '  IServerActionAccess,',
    '  IServerActionPayload,',
    '} from \'@mosetta/server-action/server\';',
    'import { listPostsToken } from \'./postListCommon\';',
    'import type { IBlogPost, IListPostsInput, IListPostsOutput } from \'./postListCommon\';',
    '',
    'const MIGRATIONS: readonly IMigration[] = [',
    '  {',
    '    name: \'001_blog_posts\',',
    '    sql: \'CREATE TABLE IF NOT EXISTS blog_posts (slug TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL, published_at TEXT NOT NULL)\',',
    '  },',
    '  {',
    '    name: \'002_seed_first_post\',',
    '    sql: "INSERT OR IGNORE INTO blog_posts (slug, title, summary, body, published_at) VALUES (\'hello-world\', \'Hello, World\', \'First post stored in SQLite.\', \'Edit this post or add more rows through server actions.\', \'2026-01-01\')",',
    '  },',
    '];',
    '',
    'interface IPostRow {',
    '  readonly slug: string;',
    '  readonly title: string;',
    '  readonly summary: string;',
    '  readonly body: string;',
    '  readonly published_at: string;',
    '}',
    '',
    'function toPost(row: IPostRow): IBlogPost {',
    '  return {',
    '    slug: row.slug,',
    '    title: row.title,',
    '    summary: row.summary,',
    '    body: row.body,',
    '    publishedAt: row.published_at,',
    '  };',
    '}',
    '',
    '@DiServerAction(listPostsToken, { description: \'List published blog posts or fetch one by slug\', readOnly: true })',
    'class ListPostsAction extends ServerAction<IListPostsInput, IListPostsOutput> {',
    '  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {',
    '    super();',
    '  }',
    '',
    '  authorize(_access: IServerActionAccess<IListPostsInput>) {',
    '    return true;',
    '  }',
    '',
    '  createSchema({ builder }: ICreateSchema) {',
    '    return builder.object({',
    '      limit: builder.number().int().min(1).max(50),',
    '      slug: builder.string().min(1).max(120).optional(),',
    '    });',
    '  }',
    '',
    '  async action({ input }: IServerActionPayload<IListPostsInput>): Promise<IListPostsOutput> {',
    '    await this.database.migrate(MIGRATIONS);',
    '    if (input.slug) {',
    '      const row = await this.database',
    '        .prepare(\'SELECT slug, title, summary, body, published_at FROM blog_posts WHERE slug = ?\')',
    '        .bind(input.slug)',
    '        .first<IPostRow>();',
    '      return { posts: row ? [toPost(row)] : [] };',
    '    }',
    '    const { results } = await this.database',
    '      .prepare(\'SELECT slug, title, summary, body, published_at FROM blog_posts ORDER BY published_at DESC LIMIT ?\')',
    '      .bind(input.limit)',
    '      .all<IPostRow>();',
    '    return { posts: results.map(toPost) };',
    '  }',
    '}',
    '',
    'export default defineServerSide({ services: [ListPostsAction] });',
    '',
  ].join('\n'));

  files.set('tiles/postList/postList.component.tsx', [
    'import { defineComponentSide, Link, useRouteParam, useSettings } from \'@mosetta/react\';',
    'import { useServerAction } from \'@mosetta/react/server-action\';',
    'import { EServerActionStart } from \'@mosetta/server-action/core\';',
    'import { listPostsToken } from \'./postListCommon\';',
    'import type { IPostListSettings } from \'./postList.settings\';',
    'import \'./postList.styles.css\';',
    '',
    'export default defineComponentSide<IPostListSettings>({',
    '  Component() {',
    '    const { heading, limit } = useSettings<IPostListSettings>();',
    '    const slug = useRouteParam(\'slug\');',
    '    const query = useServerAction({',
    '      token: listPostsToken,',
    '      input: slug ? { limit: 1, slug } : { limit },',
    '      start: EServerActionStart.START_FROM_SERVER,',
    '    });',
    '',
    '    if (query.isLoading()) {',
    '      return <section className="post-list"><p>Loading posts...</p></section>;',
    '    }',
    '',
    '    if (query.isError()) {',
    '      return <section className="post-list"><p role="alert">Failed to load posts.</p></section>;',
    '    }',
    '',
    '    const posts = query.isSuccess() ? query.serverData.posts : [];',
    '',
    '    if (slug) {',
    '      const post = posts[0];',
    '      return (',
    '        <article className="post-list post-list--detail">',
    '          {post ? (',
    '            <>',
    '              <h1 className="post-list__title">{post.title}</h1>',
    '              <time className="post-list__date">{post.publishedAt}</time>',
    '              <p className="post-list__body">{post.body}</p>',
    '            </>',
    '          ) : (',
    '            <p>Post not found.</p>',
    '          )}',
    '          <Link href="/"',
    '                className="post-list__back">',
    '            Back to all posts',
    '          </Link>',
    '        </article>',
    '      );',
    '    }',
    '',
    '    return (',
    '      <section className="post-list">',
    '        <h2 className="post-list__heading">{heading}</h2>',
    '        <ul className="post-list__items">',
    '          {posts.map((post) => (',
    '            <li key={post.slug}',
    '                className="post-list__item">',
    '              <Link href={\'/post/\' + post.slug}',
    '                    className="post-list__link">',
    '                {post.title}',
    '              </Link>',
    '              <time className="post-list__date">{post.publishedAt}</time>',
    '              <p className="post-list__summary">{post.summary}</p>',
    '            </li>',
    '          ))}',
    '        </ul>',
    '      </section>',
    '    );',
    '  },',
    '  bindable: { heading: \'text\' },',
    '  defaultSettings() {',
    '    return { heading: \'Latest Posts\', limit: 10 };',
    '  },',
    '});',
    '',
  ].join('\n'));

  files.set('tiles/postList/postList.styles.css', [
    '.post-list {',
    '  max-width: 48rem;',
    '  margin: 0 auto;',
    '  padding: 0 1.5rem 3rem;',
    '  font-family: system-ui, -apple-system, sans-serif;',
    '  color: #0f172a;',
    '}',
    '',
    '.post-list__heading {',
    '  margin: 0 0 1.25rem;',
    '  font-size: 1.25rem;',
    '}',
    '',
    '.post-list__items {',
    '  list-style: none;',
    '  margin: 0;',
    '  padding: 0;',
    '  display: grid;',
    '  gap: 1.25rem;',
    '}',
    '',
    '.post-list__item {',
    '  padding: 1.25rem;',
    '  border: 1px solid #e2e8f0;',
    '  border-radius: 0.75rem;',
    '}',
    '',
    '.post-list__link {',
    '  display: block;',
    '  font-size: 1.125rem;',
    '  font-weight: 600;',
    '  color: #0f172a;',
    '  text-decoration: none;',
    '}',
    '',
    '.post-list__date {',
    '  display: block;',
    '  margin-top: 0.25rem;',
    '  font-size: 0.875rem;',
    '  color: #64748b;',
    '}',
    '',
    '.post-list__summary,',
    '.post-list__body {',
    '  margin: 0.75rem 0 0;',
    '  color: #334155;',
    '  line-height: 1.6;',
    '}',
    '',
    '.post-list__back {',
    '  display: inline-block;',
    '  margin-top: 1.5rem;',
    '  color: #0f172a;',
    '}',
    '',
  ].join('\n'));

  files.set('pages/home/page.json', pageMetaJson());
  files.set('pages/home/versions/1.json', pageDocumentJson({
    id: 'home',
    brand,
    version,
    pattern: '/',
    children: [
      {
        id: 'blog-header',
        reference: formatTileReference(brand, 'component', 'postHeader', version),
        settings: {
          blogTitle: `${brand} Blog`,
          tagline: 'Notes and release updates.',
        },
        children: [],
      },
      {
        id: 'blog-posts',
        reference: formatTileReference(brand, 'component', 'postList', version),
        settings: {
          heading: 'Latest Posts',
          limit: 10,
        },
        children: [],
      },
    ],
  }));

  files.set('pages/post/page.json', pageMetaJson());
  files.set('pages/post/versions/1.json', pageDocumentJson({
    id: 'post',
    brand,
    version,
    pattern: '/post/{slug}',
    children: [
      {
        id: 'post-header',
        reference: formatTileReference(brand, 'component', 'postHeader', version),
        settings: {
          blogTitle: `${brand} Blog`,
          tagline: 'Notes and release updates.',
        },
        children: [],
      },
      {
        id: 'post-detail',
        reference: formatTileReference(brand, 'component', 'postList', version),
        settings: {
          heading: 'Article',
          limit: 1,
        },
        children: [],
      },
    ],
  }));
}

export function scaffoldProject(options: IScaffoldProjectOptions): Map<string, string> {
  const name = options.name.trim();
  if (!name) {
    throw new Error('Project name must be a non-empty string.');
  }

  const brand = options.brand ?? deriveBrandFromName(name);
  const brandCheck = validateBrandName(brand);
  if (!brandCheck.ok) {
    throw new Error(brandCheck.error);
  }

  const template: TProjectTemplate = options.template ?? 'starter';
  if (!PROJECT_TEMPLATES.includes(template)) {
    throw new Error(`Unknown project template "${String(template)}": expected one of ${PROJECT_TEMPLATES.join(', ')}.`);
  }

  const version = options.version ?? '0.0.1';
  if (!RELEASE_VERSION_RE.test(version)) {
    throw new Error(`Invalid project version "${version}": must match X.Y.Z (e.g. "0.0.1").`);
  }

  const paletteId = options.paletteId?.trim() || generatePaletteId();
  const files = new Map<string, string>();
  files.set('package.json', renderPackageJson(name, version));
  files.set('tsconfig.json', renderTsconfigJson());
  files.set('mosetta.json', renderMosettaJson(brandCheck.brand, paletteId));
  files.set('config.json', renderConfigJson(brandCheck.brand));
  files.set('.gitignore', renderGitignore());
  files.set('README.md', renderReadmeMd(brandCheck.brand, template));
  files.set('AGENTS.md', renderAgentsMd(brandCheck.brand, template));
  files.set('tiles/global.d.ts', 'declare module \'*.css\';\n');
  files.set('tiles/main/main.component.tsx', renderMainComponent());
  files.set('tiles/main/main.script.tsx', renderMainScript());

  if (template === 'starter') {
    addStarterTemplate(files, brandCheck.brand, version);
  } else if (template === 'blank') {
    addBlankTemplate(files, brandCheck.brand, version);
  } else {
    addBlogTemplate(files, brandCheck.brand, version);
  }

  if (options.ci && options.ci !== 'none') {
    const ci = scaffoldCi({ provider: options.ci });
    for (const [rel, content] of ci.files) {
      files.set(rel, content);
    }
  }

  return files;
}
