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
  readonly brand?: string;
  readonly paletteId?: string;
  readonly template?: TProjectTemplate;
  readonly version?: string;
  readonly ci?: TCiProvider | 'none';
}

interface IResolvedProjectConfig {
  readonly name: string;
  readonly brand: string;
  readonly template: TProjectTemplate;
  readonly version: string;
  readonly paletteId: string;
  readonly ci?: TCiProvider | 'none';
}

/** Generates a complete Mosetta project tree for the requested template and optional CI workflow. */
export class ProjectScaffold {
  constructor(private readonly ciScaffold: CiScaffold = new CiScaffold()) {}

  /** Generates a fresh stable palette GUID (`pal_<hex>`). */
  static generatePaletteId(unique: string = crypto.randomUUID()): string {
    return `pal_${unique.replace(/-/g, '')}`;
  }

  static deriveBrandFromName(name: string): string {
    return name
      .trim()
      .toLowerCase()
      .replace(/^@[^/]+\//, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
  }

  generate(options: IScaffoldProjectOptions): Map<string, string> {
    const config = this.resolveConfig(options);
    const files = new Map<string, string>();

    ProjectBaseTemplates.populate(files, {
      name: config.name,
      brand: config.brand,
      version: config.version,
      paletteId: config.paletteId,
      template: config.template,
    });

    this.populateTemplate(files, config.template, {
      brand: config.brand,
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
    const name = options.name.trim();
    if (!name) {
      throw new ScaffoldValidationError('Project name must be a non-empty string.', 'name');
    }

    const brand = options.brand ?? ProjectScaffold.deriveBrandFromName(name);
    const brandCheck = ScaffoldNames.validateBrandName(brand);
    if (!brandCheck.ok) {
      throw new ScaffoldValidationError(brandCheck.error, 'brand');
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
      name,
      brand: brandCheck.brand,
      template,
      version,
      paletteId: options.paletteId?.trim() || ProjectScaffold.generatePaletteId(),
      ci: options.ci,
    };
  }

  private populateTemplate(
    files: Map<string, string>,
    template: TProjectTemplate,
    context: { readonly brand: string; readonly version: string },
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

const defaultProjectScaffold = new ProjectScaffold();

/** @deprecated Use `ProjectScaffold.generatePaletteId(...)` instead. */
export function generatePaletteId(unique: string = crypto.randomUUID()): string {
  return ProjectScaffold.generatePaletteId(unique);
}

/** @deprecated Use `new ProjectScaffold().generate(...)` instead. */
export function scaffoldProject(options: IScaffoldProjectOptions): Map<string, string> {
  return defaultProjectScaffold.generate(options);
}
