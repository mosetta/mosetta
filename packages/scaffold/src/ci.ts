import { Errors } from '@mosetta/core';
import { ScaffoldValidationError } from './errors';
import { CiTemplates } from './templates/ciTemplates';
import type { TCiPackageManager } from './templates/ciTemplates';

export type TCiProvider = 'github' | 'gitlab';

export const CI_PROVIDERS: readonly TCiProvider[] = ['github', 'gitlab'];

export interface IScaffoldCiOptions {
  readonly provider: TCiProvider;
  /** default branch that triggers production palette releases (default: 'main') */
  readonly branch?: string;
  /** package manager used in CI jobs (default: 'pnpm') */
  readonly packageManager?: TCiPackageManager;
  /** when true for GitLab, writes `.gitlab/mosetta-ci.yml` instead of overwriting `.gitlab-ci.yml` */
  readonly existingGitlabCi?: boolean;
  /** optional Mosetta project name/namespace to prefill the CI token deep-link */
  readonly project?: string;
  /** optional Mosetta auth origin (default: https://auth.mosetta.org) */
  readonly authOrigin?: string;
  /** when true, package.json already sets packageManager so pnpm/action-setup omits explicit version */
  readonly hasPackageManager?: boolean;
}

export interface IScaffoldCiResult {
  readonly provider: TCiProvider;
  readonly files: Map<string, string>;
  readonly includeSnippet?: string;
  readonly tokenUrl: string;
  readonly secretInstructions: readonly string[];
}

export interface ICiTokenUrlOptions {
  readonly provider: TCiProvider;
  readonly project?: string;
  readonly authOrigin?: string;
}

/** Generates CI/CD workflow files and setup instructions for GitHub Actions and GitLab CI. */
export class CiScaffold {
  static buildTokenUrl(options: ICiTokenUrlOptions): string {
    const authOrigin = options.authOrigin ?? 'https://auth.mosetta.org';
    const origin = authOrigin.replace(/\/+$/, '');
    const providerLabel = options.provider === 'gitlab' ? 'GitLab CI' : 'GitHub Actions';
    const cleanedProject = typeof options.project === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/i.test(options.project.trim())
      ? options.project.trim()
      : null;
    const params = new URLSearchParams({ preset: 'ci-palette' });
    if (cleanedProject) params.set('project', cleanedProject);
    params.set('label', cleanedProject ? `${providerLabel} (${cleanedProject})` : providerLabel);
    return `${origin}/account?${params.toString()}`;
  }

  private static validateBranch(branch: string): string {
    const trimmed = branch.trim();
    if (!trimmed || /[\s"'`\\]/.test(trimmed)) {
      throw new ScaffoldValidationError(`Invalid CI branch name "${branch}".`, 'branch');
    }
    return trimmed;
  }

  generate(options: IScaffoldCiOptions): IScaffoldCiResult {
    const provider = options.provider;
    if (!CI_PROVIDERS.includes(provider)) {
      throw new ScaffoldValidationError(
        `Unknown CI provider "${String(provider)}": expected one of ${CI_PROVIDERS.join(', ')}.`,
        'provider',
      );
    }

    const branch = CiScaffold.validateBranch(options.branch ?? 'main');
    const packageManager = options.packageManager ?? 'pnpm';
    const tokenUrl = CiScaffold.buildTokenUrl({
      provider,
      project: options.project,
      authOrigin: options.authOrigin,
    });

    switch (provider) {
      case 'github':
        return this.buildGithubResult({
          branch,
          packageManager,
          hasPackageManager: options.hasPackageManager === true,
          tokenUrl,
        });
      case 'gitlab':
        return this.buildGitlabResult({
          branch,
          packageManager,
          existingGitlabCi: options.existingGitlabCi === true,
          tokenUrl,
        });
      default:
        return Errors.assertNever(provider, 'CiScaffold.generate');
    }
  }

  private buildGithubResult(params: {
    readonly branch: string;
    readonly packageManager: TCiPackageManager;
    readonly hasPackageManager: boolean;
    readonly tokenUrl: string;
  }): IScaffoldCiResult {
    const files = new Map<string, string>();
    files.set('.github/workflows/mosetta.yml', CiTemplates.renderGithubWorkflow({
      branch: params.branch,
      packageManager: params.packageManager,
      hasPackageManager: params.hasPackageManager,
    }));
    return {
      provider: 'github',
      files,
      tokenUrl: params.tokenUrl,
      secretInstructions: [
        `1. Create a CI/CD Palette token (code.edit + code.release): ${params.tokenUrl}`,
        '2. Copy the single-line token and add it as repository secret MOSETTA_TOKEN (Settings -> Secrets and variables -> Actions).',
      ],
    };
  }

  private buildGitlabResult(params: {
    readonly branch: string;
    readonly packageManager: TCiPackageManager;
    readonly existingGitlabCi: boolean;
    readonly tokenUrl: string;
  }): IScaffoldCiResult {
    const files = new Map<string, string>();
    const gitlabPath = params.existingGitlabCi ? '.gitlab/mosetta-ci.yml' : '.gitlab-ci.yml';
    files.set(gitlabPath, CiTemplates.renderGitlabPipeline({
      branch: params.branch,
      packageManager: params.packageManager,
    }));
    return {
      provider: 'gitlab',
      files,
      tokenUrl: params.tokenUrl,
      ...(params.existingGitlabCi ? { includeSnippet: `include:\n  - local: '${gitlabPath}'\n` } : {}),
      secretInstructions: [
        `1. Create a CI/CD Palette token (code.edit + code.release): ${params.tokenUrl}`,
        '2. Copy the single-line token and add it as masked CI/CD variable MOSETTA_TOKEN (Settings -> CI/CD -> Variables).',
      ],
    };
  }
}

const defaultCiScaffold = new CiScaffold();

/** @deprecated Use `CiScaffold.buildTokenUrl(...)` instead. */
export function buildCiTokenUrl(options: ICiTokenUrlOptions): string {
  return CiScaffold.buildTokenUrl(options);
}

/** @deprecated Use `new CiScaffold().generate(...)` instead. */
export function scaffoldCi(options: IScaffoldCiOptions): IScaffoldCiResult {
  return defaultCiScaffold.generate(options);
}
