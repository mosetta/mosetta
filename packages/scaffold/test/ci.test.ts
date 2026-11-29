import { describe, expect, it } from 'vitest';
import {
  CI_PROVIDERS,
  CiScaffold,
  ProjectScaffold,
} from '../src/scaffold';

describe('@mosetta/scaffold CI templates and palette GUIDs', () => {
  it('generates a fresh pal_<hex> id in mosetta.json for each scaffolded project', () => {
    const projectScaffold = new ProjectScaffold();
    const first = projectScaffold.generate({ name: 'acme-ui', template: 'blank' });
    const second = projectScaffold.generate({ name: 'acme-ui', template: 'blank' });
    const m1 = JSON.parse(first.get('mosetta.json')!) as { id?: string; brand?: string };
    const m2 = JSON.parse(second.get('mosetta.json')!) as { id?: string; brand?: string };
    expect(m1.id).toMatch(/^pal_[0-9a-f]{32}$/);
    expect(m2.id).toMatch(/^pal_[0-9a-f]{32}$/);
    expect(m1.id).not.toBe(m2.id);
    expect(ProjectScaffold.generatePaletteId('11111111-2222-3333-4444-555555555555')).toBe('pal_11111111222233334444555555555555');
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
