export type TCiPackageManager = 'pnpm' | 'npm';

export interface IGithubWorkflowRenderOptions {
  readonly branch: string;
  readonly packageManager: TCiPackageManager;
  readonly hasPackageManager: boolean;
}

export interface IGitlabPipelineRenderOptions {
  readonly branch: string;
  readonly packageManager: TCiPackageManager;
}

/** Renders GitHub Actions and GitLab CI pipeline templates for Mosetta palette projects. */
export class CiTemplates {
  static renderGithubWorkflow(options: IGithubWorkflowRenderOptions): string {
    const installSteps = CiTemplates.renderGithubInstallSteps(options.packageManager, options.hasPackageManager);
    const execPrefix = options.packageManager === 'pnpm' ? 'pnpm exec' : 'npx';
    return `# Mosetta palette CI/CD: draft preview + version check on PRs, release on ${options.branch}.
# Required repository secret: MOSETTA_TOKEN (issue one in Mosetta Cabinet -> Access tokens).
name: Mosetta Palette

on:
  pull_request:
    branches: [${options.branch}]
  push:
    branches: [${options.branch}]

concurrency:
  group: mosetta-\${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
${CiTemplates.renderGithubDraftJob(installSteps, execPrefix)}

${CiTemplates.renderGithubVerifyAndReleaseJobs(options.branch, installSteps, execPrefix)}`;
  }

  static renderGitlabPipeline(options: IGitlabPipelineRenderOptions): string {
    const installScript = options.packageManager === 'pnpm'
      ? [
        '    - corepack enable',
        '    - pnpm install --frozen-lockfile',
      ].join('\n')
      : '    - npm ci';
    const execPrefix = options.packageManager === 'pnpm' ? 'pnpm exec' : 'npx';

    return [
      `# Mosetta palette CI/CD: draft preview + version check on MRs, release on ${options.branch}.`,
      '# Required CI/CD variable: MOSETTA_TOKEN (issue one in Mosetta Cabinet -> Access tokens).',
      '# Optional variable for MR preview comments: GITLAB_TOKEN (Project Access Token with api scope).',
      '',
      'stages:',
      '  - verify',
      '  - deploy',
      '',
      '.mosetta_base:',
      '  image: node:22',
      '  before_script:',
      installScript,
      '',
      CiTemplates.renderGitlabDraftJob(execPrefix),
      '',
      CiTemplates.renderGitlabVerifyAndReleaseJobs(options.branch, execPrefix),
    ].join('\n');
  }

  private static renderGithubInstallSteps(packageManager: TCiPackageManager, hasPackageManager: boolean): string {
    if (packageManager === 'npm') {
      return [
        '      - uses: actions/setup-node@v4',
        '        with:',
        '          node-version: 22',
        '          cache: npm',
        '      - run: npm ci',
      ].join('\n');
    }

    const pnpmSetup = hasPackageManager
      ? ['      - uses: pnpm/action-setup@v4']
      : [
        '      - uses: pnpm/action-setup@v4',
        '        with:',
        '          version: 9',
      ];
    return [
      ...pnpmSetup,
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: pnpm',
      '      - run: pnpm install --frozen-lockfile',
    ].join('\n');
  }

  private static renderGithubDraftJob(installSteps: string, execPrefix: string): string {
    return `  draft:
    name: Draft preview
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    env:
      MOSETTA_TOKEN: \${{ secrets.MOSETTA_TOKEN }}
    steps:
      - uses: actions/checkout@v4
${installSteps}
      - name: Build and push draft
        env:
          PR_TITLE: \${{ github.event.pull_request.title }}
          PR_URL: \${{ github.event.pull_request.html_url }}
        run: |
          ${execPrefix} mosetta push --draft \\
            --channel "pr-\${{ github.event.pull_request.number }}" \\
            --source github-pr \\
            --title "$PR_TITLE" \\
            --url "$PR_URL" \\
            --json > .mosetta-draft.json
      - name: Update PR preview comment
        uses: actions/github-script@v7
        with:
          script: |
            const fs = require('node:fs');
            const draft = JSON.parse(fs.readFileSync('.mosetta-draft.json', 'utf8'));
            const marker = '<!-- mosetta-draft-preview -->';
            const lines = [
              marker,
              '### Mosetta Draft Preview',
              '',
              '- **Draft:** \`' + draft.draft + '\` (\`' + draft.version + '\`)',
              '- **Blocks:** ' + (draft.blocks?.length ? draft.blocks.map((b) => '\`' + b + '\`').join(', ') : 'none'),
              ...(draft.look ? ['', '[Open preview with these draft blocks](' + draft.look + ')'] : []),
            ];
            const body = lines.join('\\n');
            const { owner, repo } = context.repo;
            const issue_number = context.issue.number;
            const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number });
            const existing = comments.find((c) => typeof c.body === 'string' && c.body.includes(marker));
            if (existing) {
              await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
            } else {
              await github.rest.issues.createComment({ owner, repo, issue_number, body });
            }`;
  }

  private static renderGithubVerifyAndReleaseJobs(
    branch: string,
    installSteps: string,
    execPrefix: string,
  ): string {
    return `  version-check:
    name: Version check
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    env:
      MOSETTA_TOKEN: \${{ secrets.MOSETTA_TOKEN }}
    steps:
      - uses: actions/checkout@v4
${installSteps}
      - name: Run tests
        run: ${execPrefix} vitest run
      - name: Build palette
        run: ${execPrefix} mosetta build
      - name: Check palette version against platform
        run: ${execPrefix} mosetta push --check --no-build

  release:
    name: Release palette
    if: github.event_name == 'push' && github.ref == 'refs/heads/${branch}'
    runs-on: ubuntu-latest
    env:
      MOSETTA_TOKEN: \${{ secrets.MOSETTA_TOKEN }}
    steps:
      - uses: actions/checkout@v4
${installSteps}
      - name: Run tests
        run: ${execPrefix} vitest run
      - name: Build palette
        run: ${execPrefix} mosetta build
      - name: Release palette
        run: ${execPrefix} mosetta push --no-build
`;
  }

  private static renderGitlabDraftJob(execPrefix: string): string {
    return `mosetta:draft:
  extends: .mosetta_base
  stage: verify
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - |
      ${execPrefix} mosetta push --draft \\
        --channel "mr-\${CI_MERGE_REQUEST_IID}" \\
        --source gitlab-mr \\
        --title "\${CI_MERGE_REQUEST_TITLE}" \\
        --url "\${CI_MERGE_REQUEST_PROJECT_URL}/-/merge_requests/\${CI_MERGE_REQUEST_IID}" \\
        --json > .mosetta-draft.json
    - |
      node -e '
        const fs = require("node:fs");
        const token = process.env.GITLAB_TOKEN;
        if (!token || !process.env.CI_API_V4_URL) process.exit(0);
        const draft = JSON.parse(fs.readFileSync(".mosetta-draft.json", "utf8"));
        const marker = "<!-- mosetta-draft-preview -->";
        const body = [
          marker,
          "### Mosetta Draft Preview",
          "",
          "- **Draft:** \`" + draft.draft + "\` (\`" + draft.version + "\`)",
          "- **Blocks:** " + (draft.blocks?.length ? draft.blocks.map((b) => "\`" + b + "\`").join(", ") : "none"),
          ...(draft.look ? ["", "[Open preview with these draft blocks](" + draft.look + ")"] : []),
        ].join("\\n");
        const base = process.env.CI_API_V4_URL + "/projects/" + encodeURIComponent(process.env.CI_PROJECT_ID) + "/merge_requests/" + process.env.CI_MERGE_REQUEST_IID + "/notes";
        const headers = { "PRIVATE-TOKEN": token, "content-type": "application/json" };
        (async () => {
          const list = await fetch(base + "?per_page=100", { headers }).then((r) => (r.ok ? r.json() : []));
          const existing = Array.isArray(list) ? list.find((n) => typeof n.body === "string" && n.body.includes(marker)) : null;
          if (existing) {
            await fetch(base + "/" + existing.id, { method: "PUT", headers, body: JSON.stringify({ body }) });
          } else {
            await fetch(base, { method: "POST", headers, body: JSON.stringify({ body }) });
          }
        })();
      '`;
  }

  private static renderGitlabVerifyAndReleaseJobs(branch: string, execPrefix: string): string {
    return `mosetta:version-check:
  extends: .mosetta_base
  stage: verify
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - ${execPrefix} vitest run
    - ${execPrefix} mosetta build
    - ${execPrefix} mosetta push --check --no-build

mosetta:release:
  extends: .mosetta_base
  stage: deploy
  rules:
    - if: '$CI_COMMIT_BRANCH == "${branch}" && $CI_PIPELINE_SOURCE == "push"'
  script:
    - ${execPrefix} vitest run
    - ${execPrefix} mosetta build
    - ${execPrefix} mosetta push --no-build
`;
  }
}
