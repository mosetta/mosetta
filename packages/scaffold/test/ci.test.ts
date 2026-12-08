import { describe, expect, it } from 'vitest';
import {
  CI_PROVIDERS,
  CiScaffold,
  ProjectScaffold,
} from '../src/scaffold';

describe('@mosetta/scaffold CI templates and package-native manifests', () => {
  it('emits package.json#exports and package.json#mosetta without legacy manifest for scaffolded projects', () => {
    const projectScaffold = new ProjectScaffold();
    const first = projectScaffold.generate({ name: 'acme-ui', template: 'blank' });
    expect(first.has('mosetta.json')).toBe(false);
    const pkg = JSON.parse(first.get('package.json')!) as {
      name?: string;
      exports?: Record<string, string>;
      mosetta?: Record<string, unknown>;
    };
    expect(pkg.name).toBe('acme-ui');
    expect(pkg.exports).toEqual({
      './main': './tiles/main/main.component.tsx',
      './welcome': './tiles/welcome/welcome.component.tsx',
    });
    expect(pkg.mosetta).toEqual({ title: 'acme-ui' });
  });

  it('scaffolds GitHub Actions workflow with env-safe PR metadata, pnpm version fallback, deep-link token URL, version check, and main release', () => {
    expect(CI_PROVIDERS).toEqual(['github', 'gitlab']);
    const ciScaffold = new CiScaffold();
    const result = ciScaffold.generate({ provider: 'github', branch: 'main', packageManager: 'pnpm', project: 'ci-demo' });
    const workflow = result.files.get('.github/workflows/mosetta.yml');
    expect(workflow).toBeDefined();
    expect(workflow).toContain('version: 9');
    expect(workflow).toContain('mosetta push --draft');
    expect(workflow).toContain('--channel "pr-$' + '{{ github.event.pull_request.number }}"');
    expect(workflow).toContain('PR_TITLE: $' + '{{ github.event.pull_request.title }}');
    expect(workflow).toContain('--title "$PR_TITLE"');
    expect(workflow).toContain('--source github-pr');
    expect(workflow).toContain('<!-- mosetta-draft-preview -->');
    expect(workflow).toContain('pnpm exec vitest run');
    expect(workflow).toContain('mosetta push --check --no-build');
    expect(workflow).toContain('mosetta push --no-build');
    expect(workflow).toContain('secrets.MOSETTA_TOKEN');
    expect(result.tokenUrl).toBe('https://auth.mosetta.org/account?preset=ci-palette&project=ci-demo&label=GitHub+Actions+%28ci-demo%29');
    expect(result.secretInstructions[0]).toContain(result.tokenUrl);
    const withPm = ciScaffold.generate({ provider: 'github', packageManager: 'pnpm', hasPackageManager: true });
    expect(withPm.files.get('.github/workflows/mosetta.yml')).not.toContain('version: 9');
    expect(CiScaffold.buildTokenUrl({ provider: 'gitlab', project: 'acme', authOrigin: 'https://auth.mosetta.dev' }))
      .toBe('https://auth.mosetta.dev/account?preset=ci-palette&project=acme&label=GitLab+CI+%28acme%29');
  });

  it('scaffolds GitLab CI either as .gitlab-ci.yml or as an included file when one exists', () => {
    const ciScaffold = new CiScaffold();
    const fresh = ciScaffold.generate({ provider: 'gitlab', branch: 'production', packageManager: 'npm', existingGitlabCi: false });
    const freshContent = fresh.files.get('.gitlab-ci.yml');
    expect(freshContent).toBeDefined();
    expect(fresh.includeSnippet).toBeUndefined();
    expect(freshContent).toContain('npm ci');
    expect(freshContent).toContain('--channel "mr-$' + '{CI_MERGE_REQUEST_IID}"');
    expect(freshContent).toContain('--source gitlab-mr');
    expect(freshContent).toContain('npx vitest run');
    expect(freshContent).toContain('mosetta push --check --no-build');
    expect(freshContent).toContain('$CI_COMMIT_BRANCH == "production"');

    const included = ciScaffold.generate({ provider: 'gitlab', existingGitlabCi: true });
    expect(included.files.has('.gitlab-ci.yml')).toBe(false);
    expect(included.files.has('.gitlab/mosetta-ci.yml')).toBe(true);
    expect(included.includeSnippet).toContain('local: \'.gitlab/mosetta-ci.yml\'');
  });

  it('includes CI files in ProjectScaffold when ci option is specified', () => {
    const projectScaffold = new ProjectScaffold();
    const withGithub = projectScaffold.generate({ name: 'demo', template: 'blank', ci: 'github' });
    expect(withGithub.has('.github/workflows/mosetta.yml')).toBe(true);
    const withoutCi = projectScaffold.generate({ name: 'demo', template: 'blank', ci: 'none' });
    expect(withoutCi.has('.github/workflows/mosetta.yml')).toBe(false);
  });
});
