import { escapeSingleQuoted } from './tileServerTemplates';
import type { ITileRenderConfig } from './tileServerTemplates';

/** Renders React component and scoped CSS templates for a scaffolded tile. */
export class TileUiTemplates {
  static renderComponentFile(config: ITileRenderConfig): string {
    const { name, pascal, kebab, title, settings, server } = config;
    const settingsType = settings ? `I${pascal}Settings` : 'Record<string, never>';
    const lines: string[] = [
      ...TileUiTemplates.renderComponentImports(config),
      '',
      `export default defineComponentSide<${settingsType}>({`,
      '  Component() {',
    ];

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
    lines.push(...TileUiTemplates.renderComponentActions(config));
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

    lines.push('});', '');
    return lines.join('\n');
  }

  static renderStylesFile(config: ITileRenderConfig): string {
    const { kebab, server } = config;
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
      blocks.push(...TileUiTemplates.renderServerStyles(kebab));
    }

    return `${blocks.join('\n\n')}\n`;
  }

  private static renderComponentImports(config: ITileRenderConfig): string[] {
    const reactImports = config.settings ? 'defineComponentSide, useSettings' : 'defineComponentSide';
    const lines: string[] = [`import { ${reactImports} } from '@mosetta/react';`];

    if (config.server) {
      lines.push('import { useServerAction } from \'@mosetta/react/server-action\';');
      lines.push('import { EServerActionStart } from \'@mosetta/server-action/core\';');
      lines.push(`import { ${config.name}ActionToken } from './${config.name}Common';`);
    }
    if (config.settings) {
      lines.push(`import type { I${config.pascal}Settings } from './${config.name}.settings';`);
    }
    if (config.styles) {
      lines.push(`import './${config.name}.styles.css';`);
    }
    return lines;
  }

  private static renderComponentActions(config: ITileRenderConfig): string[] {
    if (!config.server) {
      return [];
    }
    const { kebab, name } = config;
    return [
      `        <div className="${kebab}__actions">`,
      '          <button type="button"',
      `                  className="${kebab}__button"`,
      '                  disabled={run.isLoading()}',
      `                  onClick={() => run.start?.({ key: '${name}', delta: 1 })}>`,
      '            {run.isLoading() ? \'Working...\' : \'Run action\'}',
      '          </button>',
      '          {run.isSuccess() ? (',
      `            <p className="${kebab}__status">Total: {run.serverData.total}</p>`,
      '          ) : null}',
      '          {run.isError() ? (',
      `            <p className="${kebab}__error" role="alert">Error: {run.serverError.code}</p>`,
      '          ) : null}',
      '        </div>',
    ];
  }

  private static renderServerStyles(kebab: string): string[] {
    return [
      [
        `.${kebab}__actions {`,
        '  display: flex;',
        '  align-items: center;',
        '  gap: 0.75rem;',
        '  margin-top: 1rem;',
        '}',
      ].join('\n'),
      [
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
      ].join('\n'),
      [
        `.${kebab}__button:disabled {`,
        '  opacity: 0.6;',
        '  cursor: not-allowed;',
        '}',
      ].join('\n'),
      [
        `.${kebab}__status {`,
        '  margin: 0;',
        '  font-weight: 500;',
        '}',
      ].join('\n'),
      [
        `.${kebab}__error {`,
        '  margin: 0;',
        '  color: #b91c1c;',
        '}',
      ].join('\n'),
    ];
  }
}
