import { ScaffoldNames } from '../validation';
import { ProjectDocsTemplates } from './projectDocsTemplates';
import { ProjectTestTemplates } from './projectTestTemplates';

export type TProjectTemplate = 'starter' | 'blank' | 'blog';

export interface IProjectBaseContext {
  readonly name: string;
  readonly version: string;
  readonly template: TProjectTemplate;
}

export interface IProjectTemplateContext {
  readonly packageName: string;
  readonly version: string;
}

export interface IPageDocumentParams {
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  readonly pattern: string;
  readonly children: readonly Record<string, unknown>[];
}

const SHARED_SINGLETONS = {
  react: { singleton: true },
  'react-dom': { singleton: true },
  scheduler: { singleton: true },
  '@mosetta/di': { singleton: true },
  '@mosetta/runtime': { singleton: true },
};

function exportsForTemplate(template: TProjectTemplate): Record<string, string> {
  const base: Record<string, string> = {
    './main': './tiles/main/main.component.tsx',
  };
  if (template === 'starter') {
    base['./hero'] = './tiles/hero/hero.component.tsx';
    base['./counter'] = './tiles/counter/counter.component.tsx';
  } else if (template === 'blank') {
    base['./welcome'] = './tiles/welcome/welcome.component.tsx';
  } else if (template === 'blog') {
    base['./postHeader'] = './tiles/postHeader/postHeader.component.tsx';
    base['./postList'] = './tiles/postList/postList.component.tsx';
  }
  return base;
}

/** Renders manifests, root tiles, guides, and page documents shared by all project templates. */
export class ProjectBaseTemplates {
  static pageMetaJson(): string {
    return `${JSON.stringify({
      scopeId: 'common',
      accessVersion: 1,
      live: 1,
      versions: {
        1: 'published',
      },
    }, null, 2)}\n`;
  }

  static pageDocumentJson(params: IPageDocumentParams): string {
    return `${JSON.stringify({
      id: params.id,
      reference: ScaffoldNames.formatTileReference({
        pkg: params.packageName,
        type: 'component',
        name: 'main',
        version: params.version,
      }),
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

  static populate(files: Map<string, string>, context: IProjectBaseContext): void {
    files.set('package.json', ProjectBaseTemplates.renderPackageJson(context.name, context.version, context.template));
    files.set('pnpm-workspace.yaml', ProjectBaseTemplates.renderPnpmWorkspaceYaml());
    files.set('tsconfig.json', ProjectBaseTemplates.renderTsconfigJson());
    files.set('vitest.config.ts', ProjectTestTemplates.renderVitestConfig());
    files.set('config.json', ProjectBaseTemplates.renderConfigJson(context.name));
    files.set('.gitignore', ProjectBaseTemplates.renderGitignore());
    files.set('README.md', ProjectDocsTemplates.renderReadmeMd(context.name, context.template));
    files.set('AGENTS.md', ProjectDocsTemplates.renderAgentsMd(context.name, context.template));
    files.set('tiles/global.d.ts', 'declare module \'*.css\';\n');
    files.set('tiles/main/main.component.tsx', ProjectBaseTemplates.renderMainComponent());
    files.set('tiles/main/main.script.tsx', ProjectBaseTemplates.renderMainScript());
  }

  private static renderPackageJson(name: string, version: string, template: TProjectTemplate): string {
    return `${JSON.stringify({
      name,
      version,
      private: true,
      type: 'module',
      exports: exportsForTemplate(template),
      mosetta: {
        title: name,
      },
      scripts: {
        dev: 'mosetta dev',
        build: 'mosetta build',
        test: 'vitest run',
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
        '@mosetta/testing': 'latest',
        '@types/react': '^19.0.0',
        '@types/react-dom': '^19.0.0',
        typescript: '^5.7.0',
        vitest: '^3.2.0',
      },
    }, null, 2)}\n`;
  }

  /**
   * pnpm reads its settings from this file, never from `package.json#pnpm` (ignored since pnpm 11).
   * esbuild needs its install script: `onlyBuiltDependencies` is read by pnpm 10, `allowBuilds` by
   * pnpm 11+, and `packages` keeps the file valid for pnpm 9, which refuses an empty one.
   */
  private static renderPnpmWorkspaceYaml(): string {
    return [
      '# pnpm reads its settings here; package.json#pnpm is ignored since pnpm 11.',
      '# `packages` names no folder on purpose: pnpm 9 refuses a workspace file without it.',
      'packages:',
      '  - packages/*',
      'onlyBuiltDependencies:',
      '  - esbuild',
      'allowBuilds:',
      '  esbuild: true',
      '',
    ].join('\n');
  }

  private static renderTsconfigJson(): string {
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
      include: ['tiles/**/*.ts', 'tiles/**/*.tsx', 'tests/**/*.ts', 'tests/**/*.tsx'],
    }, null, 2)}\n`;
  }

  private static renderConfigJson(packageName: string): string {
    return `${JSON.stringify({
      namespace: packageName,
    }, null, 2)}\n`;
  }

  private static renderGitignore(): string {
    return [
      'node_modules/',
      'dist/',
      '.mosetta/',
      '',
    ].join('\n');
  }

  private static renderMainComponent(): string {
    return [
      'import { defineRootComponentSide } from \'@mosetta/react\';',
      'import { defaultReactRoot } from \'@mosetta/react/start\';',
      '',
      'export default defineRootComponentSide(defaultReactRoot);',
      '',
    ].join('\n');
  }

  private static renderMainScript(): string {
    return [
      'import { startAndMount } from \'@mosetta/react/start\';',
      '',
      'void startAndMount();',
      '',
    ].join('\n');
  }
}
