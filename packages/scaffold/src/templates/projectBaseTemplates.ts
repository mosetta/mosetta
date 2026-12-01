import { ScaffoldNames } from '../validation';
import { ProjectDocsTemplates } from './projectDocsTemplates';

export type TProjectTemplate = 'starter' | 'blank' | 'blog';

export interface IProjectBaseContext {
  readonly name: string;
  readonly brand: string;
  readonly version: string;
  readonly paletteId: string;
  readonly template: TProjectTemplate;
}

export interface IProjectTemplateContext {
  readonly brand: string;
  readonly version: string;
}

export interface IPageDocumentParams {
  readonly id: string;
  readonly brand: string;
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
        brand: params.brand,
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
    files.set('package.json', ProjectBaseTemplates.renderPackageJson(context.name, context.version));
    files.set('tsconfig.json', ProjectBaseTemplates.renderTsconfigJson());
    files.set('mosetta.json', ProjectBaseTemplates.renderMosettaJson(context.brand, context.paletteId));
    files.set('config.json', ProjectBaseTemplates.renderConfigJson(context.brand));
    files.set('.gitignore', ProjectBaseTemplates.renderGitignore());
    files.set('README.md', ProjectDocsTemplates.renderReadmeMd(context.brand, context.template));
    files.set('AGENTS.md', ProjectDocsTemplates.renderAgentsMd(context.brand, context.template));
    files.set('tiles/global.d.ts', 'declare module \'*.css\';\n');
    files.set('tiles/main/main.component.tsx', ProjectBaseTemplates.renderMainComponent());
    files.set('tiles/main/main.script.tsx', ProjectBaseTemplates.renderMainScript());
  }

  private static renderPackageJson(name: string, version: string): string {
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
      pnpm: {
        onlyBuiltDependencies: ['esbuild'],
      },
    }, null, 2)}\n`;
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
      include: ['tiles/**/*.ts', 'tiles/**/*.tsx'],
    }, null, 2)}\n`;
  }

  private static renderMosettaJson(brand: string, paletteId: string): string {
    return `${JSON.stringify({
      id: paletteId,
      type: 'library',
      brand,
      devLibraries: ['@mosetta/editor'],
    }, null, 2)}\n`;
  }

  private static renderConfigJson(brand: string): string {
    return `${JSON.stringify({
      namespace: brand,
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
