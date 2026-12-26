export interface ITileRenderConfig {
  readonly name: string;
  readonly pascal: string;
  readonly kebab: string;
  readonly title: string;
  readonly description: string;
  readonly ui: boolean;
  readonly settings: boolean;
  readonly server: boolean;
  readonly styles: boolean;
}

export function escapeSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'');
}

function sqlTableName(kebab: string): string {
  return `${kebab.replace(/-/g, '_')}_items`;
}

/** Renders settings schema, shared action tokens, and server action files for a scaffolded tile. */
export class TileServerTemplates {
  static renderSettingsFile(config: ITileRenderConfig): string {
    return [
      'import { bindable, settingsOf, z } from \'@mosetta/settings\';',
      '',
      `export interface I${config.pascal}Settings {`,
      '  readonly title: string;',
      '  readonly subtitle?: string;',
      '}',
      '',
      `export const settings = settingsOf<I${config.pascal}Settings>()(z.object({`,
      '  title: bindable(z.string().describe(\'Primary heading displayed by the tile\')),',
      '  subtitle: bindable(z.string().describe(\'Optional supporting text below the heading\')).optional(),',
      `}).describe('${escapeSingleQuoted(config.description)}'));`,
      '',
    ].join('\n');
  }

  static renderCommonFile(config: ITileRenderConfig): string {
    return [
      'import { ServerActionToken } from \'@mosetta/server-action/core\';',
      '',
      `export interface I${config.pascal}Input {`,
      '  readonly key: string;',
      '  readonly delta?: number;',
      '}',
      '',
      `export interface I${config.pascal}Output {`,
      '  readonly key: string;',
      '  readonly total: number;',
      '}',
      '',
      `export const ${config.name}ActionToken = new ServerActionToken<I${config.pascal}Input, I${config.pascal}Output>({`,
      '  actionName: \'run\',',
      '});',
      '',
    ].join('\n');
  }

  static renderServerFile(config: ITileRenderConfig): string {
    const { name, pascal, kebab, description } = config;
    const table = sqlTableName(kebab);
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
      `@DiServerAction(${name}ActionToken, { description: '${escapeSingleQuoted(description)}', capabilities: ['database.write'] })`,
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
}
