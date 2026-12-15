import type { ITileRenderConfig } from './tileServerTemplates';

/** Renders the starter test of a scaffolded tile on `@mosetta/testing`, run by the project's `pnpm test`. */
export class TileTestTemplates {
  static renderTestFile(config: ITileRenderConfig): string {
    const cases = [
      ...(config.ui ? [TileTestTemplates.renderComponentCase(config)] : []),
      ...(config.server ? [TileTestTemplates.renderServerCase(config)] : []),
    ].join('\n\n');
    return `${TileTestTemplates.renderImports(config)}\n\ndescribe('${config.kebab} tile', () => {\n${cases}\n});\n`;
  }

  private static renderImports(config: ITileRenderConfig): string {
    const { name } = config;
    const helpers = [config.ui ? 'renderTile' : null, config.server ? 'createActionTestEnv' : null].filter(Boolean);
    return [
      'import { describe, expect, it } from \'vitest\';',
      `import { ${helpers.join(', ')} } from '@mosetta/testing';`,
      ...(config.ui ? [`import ${name}Tile from '../tiles/${name}/${name}.component';`] : []),
      ...(config.server
        ? [
          `import ${name}Server from '../tiles/${name}/${name}.server';`,
          `import { ${name}ActionToken } from '../tiles/${name}/${name}Common';`,
        ]
        : []),
    ].join('\n');
  }

  private static renderComponentCase(config: ITileRenderConfig): string {
    const { name, kebab } = config;
    const unmount = ['    } finally {', '      await view.unmount();', '    }', '  });'];
    const titleCheck = `      expect(view.query('.${kebab}__title')?.textContent).toBe(${JSON.stringify(config.title)});`;
    if (!config.server) {
      const check = config.settings
        ? titleCheck
        : `      expect(view.query('.${kebab}')).not.toBeNull();`;
      return [
        `  it('${config.settings ? 'renders its settings' : 'renders'}', async () => {`,
        `    const view = await renderTile(${name}Tile);`,
        '    try {',
        check,
        ...unmount,
      ].join('\n');
    }
    return [
      '  it(\'renders and runs its action from the button\', async () => {',
      `    const view = await renderTile(${name}Tile, {`,
      '      actions: {',
      `        run: () => ({ key: '${name}', total: 7 }),`,
      '      },',
      '    });',
      '    try {',
      ...(config.settings ? [titleCheck] : []),
      `      await view.click('.${kebab}__button');`,
      `      expect(view.query('.${kebab}__status')?.textContent).toBe('Total: 7');`,
      ...unmount,
    ].join('\n');
  }

  private static renderServerCase(config: ITileRenderConfig): string {
    const { name } = config;
    return [
      '  it(\'persists deltas in in-memory SQLite and rejects invalid input\', async () => {',
      `    const env = await createActionTestEnv(${name}Server);`,
      '    try {',
      `      const first = await env.invoke(${name}ActionToken, { key: 'home', delta: 2 });`,
      '      expect(first.ok).toBe(true);',
      '      expect(first.data).toEqual({ key: \'home\', total: 2 });',
      '',
      `      const again = await env.invoke(${name}ActionToken, { key: 'home', delta: 3 });`,
      '      expect(again.data).toEqual({ key: \'home\', total: 5 });',
      '',
      `      const invalid = await env.invoke(${name}ActionToken, { key: '', delta: 1 });`,
      '      expect(invalid.ok).toBe(false);',
      '      expect(invalid.status).toBe(400);',
      '    } finally {',
      '      env.dispose();',
      '    }',
      '  });',
    ].join('\n');
  }
}
