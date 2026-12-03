import { Errors } from '@mosetta/core';
import { CiScaffold } from './ci';
import type { TCiProvider } from './ci';
import { ScaffoldValidationError } from './errors';
import { BlankProjectTemplate } from './templates/blankTemplate';
import { BlogProjectTemplate } from './templates/blogTemplate';
import { ProjectBaseTemplates } from './templates/projectBaseTemplates';
import type { TProjectTemplate } from './templates/projectBaseTemplates';
import { StarterProjectTemplate } from './templates/starterTemplate';
import { RELEASE_VERSION_RE, ScaffoldNames } from './validation';

export type { TProjectTemplate } from './templates/projectBaseTemplates';

export const PROJECT_TEMPLATES: readonly TProjectTemplate[] = ['starter', 'blank', 'blog'];

export interface IScaffoldProjectOptions {
  readonly name: string;
  readonly template?: TProjectTemplate;
  readonly version?: string;
  readonly ci?: TCiProvider | 'none';
}

interface IResolvedProjectConfig {
  readonly name: string;
  readonly template: TProjectTemplate;
  readonly version: string;
  readonly ci?: TCiProvider | 'none';
}

/** Generates a complete Mosetta project tree for the requested template and optional CI workflow. */
export class ProjectScaffold {
  constructor(private readonly ciScaffold: CiScaffold = new CiScaffold()) {}

  generate(options: IScaffoldProjectOptions): Map<string, string> {
    const config = this.resolveConfig(options);
    const files = new Map<string, string>();

    ProjectBaseTemplates.populate(files, {
      name: config.name,
      version: config.version,
      template: config.template,
    });

    this.populateTemplate(files, config.template, {
      packageName: config.name,
      version: config.version,
    });

    if (config.ci && config.ci !== 'none') {
      const ci = this.ciScaffold.generate({ provider: config.ci });
      for (const [rel, content] of ci.files) {
        files.set(rel, content);
      }
    }

    return files;
  }

  private resolveConfig(options: IScaffoldProjectOptions): IResolvedProjectConfig {
    const nameCheck = ScaffoldNames.validatePackageName(options.name);
    if (!nameCheck.ok) {
      throw new ScaffoldValidationError(nameCheck.error, 'name');
    }

    const template: TProjectTemplate = options.template ?? 'starter';
    if (!PROJECT_TEMPLATES.includes(template)) {
      throw new ScaffoldValidationError(
        `Unknown project template "${String(template)}": expected one of ${PROJECT_TEMPLATES.join(', ')}.`,
        'template',
      );
    }

    const version = options.version ?? '0.0.1';
    if (!RELEASE_VERSION_RE.test(version)) {
      throw new ScaffoldValidationError(
        `Invalid project version "${version}": must match X.Y.Z (e.g. "0.0.1").`,
        'version',
      );
    }

    return {
      name: nameCheck.name,
      template,
      version,
      ci: options.ci,
    };
  }

  private populateTemplate(
    files: Map<string, string>,
    template: TProjectTemplate,
    context: { readonly packageName: string; readonly version: string },
  ): void {
    switch (template) {
      case 'starter':
        StarterProjectTemplate.populate(files, context);
        return;
      case 'blank':
        BlankProjectTemplate.populate(files, context);
        return;
      case 'blog':
        BlogProjectTemplate.populate(files, context);
        return;
      default:
        Errors.assertNever(template, 'ProjectScaffold.populateTemplate');
    }
  }
}
