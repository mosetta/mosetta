import { toKebabCase, toPascalCase, validateBrandName, validateTileName } from './validation';

export interface IScaffoldTileOptions {
  readonly name: string;
  readonly brand?: string;
  readonly ui?: boolean;
  readonly settings?: boolean;
  readonly server?: boolean;
  readonly styles?: boolean;
  readonly description?: string;
}

function humanizeTileName(name: string): string {
  const spaced = toKebabCase(name).replace(/-/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function sqlTableName(name: string): string {
  return `${toKebabCase(name).replace(/-/g, '_')}_items`;
}

function escapeSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'');
}

function renderSettingsFile(pascal: string, description: string): string {
  return [
    'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
    '',
    `export interface I${pascal}Settings {`,
    '  readonly title: string;',
    '  readonly subtitle?: string;',
    '}',
    '',
    `export const settings = settingsOf<I${pascal}Settings>()(z.object({`,
    '  title: bindable(z.string().describe(\'Primary heading displayed by the tile\')),',
    '  subtitle: bindable(z.string().describe(\'Optional supporting text below the heading\')).optional(),',
    `}).describe('${escapeSingleQuoted(description)}'));`,
    '',
  ].join('\n');
}

function renderCommonFile(name: string, pascal: string): string {
  return [
    'import { ServerActionToken } from \'@mosetta/server-action/core\';',
    '',
    `export interface I${pascal}Input {`,
    '  readonly key: string;',
    '  readonly delta?: number;',
    '}',
    '',
    `export interface I${pascal}Output {`,
    '  readonly key: string;',
    '  readonly total: number;',
    '}',
    '',
    `export const ${name}ActionToken = new ServerActionToken<I${pascal}Input, I${pascal}Output>({`,
    '  actionName: \'run\',',
    '});',
    '',
  ].join('\n');
}

function renderServerFile(name: string, pascal: string, description: string): string {
  const table = sqlTableName(name);
  return [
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
    `import { ${name}ActionToken } from './${name}Common';`,
    `import type { I${pascal}Input, I${pascal}Output } from './${name}Common';`,
    '',
    'const MIGRATIONS: readonly IMigration[] = [',
    '  {',
    `    name: '001_${table}',`,
    `    sql: 'CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, total INTEGER NOT NULL DEFAULT 0)',`,
    '  },',
    '];',
    '',
    `@DiServerAction(${name}ActionToken, { description: '${escapeSingleQuoted(description)}' })`,
    `class ${pascal}Action extends ServerAction<I${pascal}Input, I${pascal}Output> {`,
    '  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {',
    '    super();',
    '  }',
    '',
    `  authorize(_access: IServerActionAccess<I${pascal}Input>) {`,
    '    return true;',
    '  }',
    '',
    '  createSchema({ builder }: ICreateSchema) {',
    '    return builder.object({',
    '      key: builder.string().min(1).max(64),',
    '      delta: builder.number().int().min(-100).max(100).optional(),',
    '    });',
    '  }',
    '',
    `  async action({ input }: IServerActionPayload<I${pascal}Input>): Promise<I${pascal}Output> {`,
    '    await this.database.migrate(MIGRATIONS);',
    '    const delta = input.delta ?? 1;',
    '    const row = await this.database',
    `      .prepare('INSERT INTO ${table} (key, total) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET total = total + excluded.total RETURNING total')`,
    '      .bind(input.key, delta)',
    '      .first<{ total: number }>();',
    '    return { key: input.key, total: row?.total ?? delta };',
    '  }',
    '}',
    '',
    `export default defineServerSide({ services: [${pascal}Action] });`,
    '',
  ].join('\n');
}

function renderComponentFile(params: {
  readonly name: string;
  readonly pascal: string;
  readonly kebab: string;
  readonly title: string;
  readonly settings: boolean;
  readonly server: boolean;
  readonly styles: boolean;
}): string {
  const { name, pascal, kebab, title, settings, server, styles } = params;
  const reactImports = settings ? 'defineComponentSide, useSettings' : 'defineComponentSide';
  const lines: string[] = [
    `import { ${reactImports} } from '@mosetta/react';`,
  ];

  if (server) {
    lines.push('import { useServerAction } from \'@mosetta/react/server-action\';');
    lines.push('import { EServerActionStart } from \'@mosetta/server-action/core\';');
    lines.push(`import { ${name}ActionToken } from './${name}Common';`);
  }

  if (settings) {
    lines.push(`import type { I${pascal}Settings } from './${name}.settings';`);
  }

  if (styles) {
    lines.push(`import './${name}.styles.css';`);
  }

  const settingsType = settings ? `I${pascal}Settings` : 'Record<string, never>';

  lines.push('');
  lines.push(`export default defineComponentSide<${settingsType}>({`);
  lines.push('  Component() {');

  if (settings) {
    lines.push(`    const { title, subtitle } = useSettings<I${pascal}Settings>();`);
  }

  if (server) {
    lines.push('    const run = useServerAction({');
    lines.push(`      token: ${name}ActionToken,`);
    lines.push('      start: EServerActionStart.START_MANUAL,');
    lines.push('    });');
  }

  lines.push('    return (');
  lines.push(`      <section className="${kebab}">`);
  if (settings) {
    lines.push(`        <h2 className="${kebab}__title">{title}</h2>`);
    lines.push(`        {subtitle ? <p className="${kebab}__subtitle">{subtitle}</p> : null}`);
  } else {
    lines.push(`        <h2 className="${kebab}__title">${title}</h2>`);
  }

  if (server) {
    lines.push(`        <div className="${kebab}__actions">`);
    lines.push('          <button type="button"');
    lines.push(`                  className="${kebab}__button"`);
    lines.push('                  disabled={run.isLoading()}');
    lines.push(`                  onClick={() => run.start?.({ key: '${name}', delta: 1 })}>`);
    lines.push('            {run.isLoading() ? \'Working...\' : \'Run action\'}');
    lines.push('          </button>');
    lines.push('          {run.isSuccess() ? (');
    lines.push(`            <p className="${kebab}__status">Total: {run.serverData.total}</p>`);
    lines.push('          ) : null}');
    lines.push('          {run.isError() ? (');
    lines.push(`            <p className="${kebab}__error" role="alert">Error: {run.serverError.code}</p>`);
    lines.push('          ) : null}');
    lines.push('        </div>');
  }

  lines.push('      </section>');
  lines.push('    );');
  lines.push('  },');

  if (settings) {
    lines.push('  bindable: { title: \'text\', subtitle: \'text\' },');
    lines.push('  defaultSettings() {');
    lines.push(`    return { title: '${escapeSingleQuoted(title)}', subtitle: 'Edit these settings in the workbench.' };`);
    lines.push('  },');
  } else {
    lines.push('  defaultSettings() {');
    lines.push('    return {};');
    lines.push('  },');
  }

  lines.push('});');
  lines.push('');

  return lines.join('\n');
}

function renderStylesFile(kebab: string, server: boolean): string {
  const blocks: string[] = [
    [
      `.${kebab} {`,
      '  padding: 1.5rem;',
      '  border: 1px solid #e2e8f0;',
      '  border-radius: 0.75rem;',
      '  background: #ffffff;',
      '  color: #0f172a;',
      '  font-family: system-ui, -apple-system, sans-serif;',
      '}',
    ].join('\n'),
    [
      `.${kebab}__title {`,
      '  margin: 0 0 0.5rem;',
      '  font-size: 1.25rem;',
      '  font-weight: 600;',
      '  line-height: 1.3;',
      '}',
    ].join('\n'),
    [
      `.${kebab}__subtitle {`,
      '  margin: 0;',
      '  color: #475569;',
      '  line-height: 1.5;',
      '}',
    ].join('\n'),
  ];

  if (server) {
    blocks.push([
      `.${kebab}__actions {`,
      '  display: flex;',
      '  align-items: center;',
      '  gap: 0.75rem;',
      '  margin-top: 1rem;',
      '}',
    ].join('\n'));
    blocks.push([
      `.${kebab}__button {`,
      '  padding: 0.5rem 1rem;',
      '  border: 0;',
      '  border-radius: 0.5rem;',
      '  background: #0f172a;',
      '  color: #ffffff;',
      '  font: inherit;',
      '  font-weight: 500;',
      '  cursor: pointer;',
      '}',
    ].join('\n'));
    blocks.push([
      `.${kebab}__button:disabled {`,
      '  opacity: 0.6;',
      '  cursor: not-allowed;',
      '}',
    ].join('\n'));
    blocks.push([
      `.${kebab}__status {`,
      '  margin: 0;',
      '  font-weight: 500;',
      '}',
    ].join('\n'));
    blocks.push([
      `.${kebab}__error {`,
      '  margin: 0;',
      '  color: #b91c1c;',
      '}',
    ].join('\n'));
  }

  return `${blocks.join('\n\n')}\n`;
}

export function scaffoldTile(options: IScaffoldTileOptions): Map<string, string> {
  const nameCheck = validateTileName(options.name);
  if (!nameCheck.ok) {
    throw new Error(nameCheck.error);
  }

  if (options.brand !== undefined) {
    const brandCheck = validateBrandName(options.brand);
    if (!brandCheck.ok) {
      throw new Error(brandCheck.error);
    }
  }

  const ui = options.ui ?? true;
  const settings = options.settings ?? true;
  const server = options.server ?? false;
  const styles = options.styles ?? true;

  if (!ui && !server) {
    throw new Error('Tile scaffold requires at least one of "ui" or "server" to be enabled.');
  }

  const name = nameCheck.name;
  const pascal = toPascalCase(name);
  const kebab = toKebabCase(name);
  const title = humanizeTileName(name);
  const description = options.description?.trim() || `${title} tile`;
  const dir = `tiles/${name}`;
  const files = new Map<string, string>();

  if (settings) {
    files.set(`${dir}/${name}.settings.ts`, renderSettingsFile(pascal, description));
  }

  if (server) {
    files.set(`${dir}/${name}Common.ts`, renderCommonFile(name, pascal));
    files.set(`${dir}/${name}.server.ts`, renderServerFile(name, pascal, description));
  }

  if (ui) {
    files.set(`${dir}/${name}.component.tsx`, renderComponentFile({
      name,
      pascal,
      kebab,
      title,
      settings,
      server,
      styles,
    }));
  }

  if (ui && styles) {
    files.set(`${dir}/${name}.styles.css`, renderStylesFile(kebab, server));
  }

  return files;
}
