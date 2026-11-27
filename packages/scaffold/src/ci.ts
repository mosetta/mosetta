export type TCiProvider = 'github' | 'gitlab';

export const CI_PROVIDERS: readonly TCiProvider[] = ['github', 'gitlab'];

export interface IScaffoldCiOptions {
  readonly provider: TCiProvider;
  /** default branch that triggers production palette releases (default: 'main') */
  readonly branch?: string;
  /** package manager used in CI jobs (default: 'pnpm') */
  readonly packageManager?: 'pnpm' | 'npm';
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

export function buildCiTokenUrl({
  provider,
  project,
  authOrigin = 'https://auth.mosetta.org',
}: {
  readonly provider: TCiProvider;
  readonly project?: string;
  readonly authOrigin?: string;
}): string {
  const origin = authOrigin.replace(/\/+$/, '');
  const providerLabel = provider === 'gitlab' ? 'GitLab CI' : 'GitHub Actions';
  const cleanedProject = typeof project === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/i.test(project.trim())
    ? project.trim()
    : null;
  const params = new URLSearchParams({ preset: 'ci-palette' });
  if (cleanedProject) params.set('project', cleanedProject);
  params.set('label', cleanedProject ? `${providerLabel} (${cleanedProject})` : providerLabel);
  return `${origin}/account?${params.toString()}`;
}

function validateBranch(branch: string): string {
  const trimmed = branch.trim();
  if (!trimmed || /[\s"'`\\]/.test(trimmed)) {
    throw new Error(`Invalid CI branch name "${branch}".`);
  }
  return trimmed;
}

function renderGithubWorkflow(branch: string, packageManager: 'pnpm' | 'npm', hasPackageManager = false): string {
  const pnpmSetup = hasPackageManager
    ? ['      - uses: pnpm/action-setup@v4']
    : [
      '      - uses: pnpm/action-setup@v4',
      '        with:',
      '          version: 9',
    ];
  const installSteps = packageManager === 'pnpm'
    ? [
      ...pnpmSetup,
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: pnpm',
      '      - run: pnpm install --frozen-lockfile',
    ].join('\n')
    : [
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 22',
      '          cache: npm',
      '      - run: npm ci',
    ].join('\n');

  const execPrefix = packageManager === 'pnpm' ? 'pnpm exec' : 'npx';

  return `# Mosetta palette CI/CD: draft preview + version check on PRs, release on ${branch}.
# Required repository secret: MOSETTA_TOKEN (issue one in Mosetta Cabinet -> Access tokens).
name: Mosetta Palette

on:
  pull_request:
    branches: [${branch}]
  push:
    branches: [${branch}]

concurrency:
  group: mosetta-\${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  draft:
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
            }

  version-check:
    name: Version check
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    env:
      MOSETTA_TOKEN: \${{ secrets.MOSETTA_TOKEN }}
    steps:
      - uses: actions/checkout@v4
${installSteps}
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
      - name: Build palette
        run: ${execPrefix} mosetta build
      - name: Release palette
        run: ${execPrefix} mosetta push --no-build
`;
}

function renderGitlabPipeline(branch: string, packageManager: 'pnpm' | 'npm'): string {
  const installScript = packageManager === 'pnpm'
    ? [
      '    - corepack enable',
      '    - pnpm install --frozen-lockfile',
    ].join('\n')
    : '    - npm ci';

  const execPrefix = packageManager === 'pnpm' ? 'pnpm exec' : 'npx';

  return `# Mosetta palette CI/CD: draft preview + version check on MRs, release on ${branch}.
# Required CI/CD variable: MOSETTA_TOKEN (issue one in Mosetta Cabinet -> Access tokens).
# Optional variable for MR preview comments: GITLAB_TOKEN (Project Access Token with api scope).

stages:
  - verify
  - deploy

.mosetta_base:
  image: node:22
  before_script:
${installScript}

mosetta:draft:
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
      '

mosetta:version-check:
  extends: .mosetta_base
  stage: verify
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - ${execPrefix} mosetta build
    - ${execPrefix} mosetta push --check --no-build

mosetta:release:
  extends: .mosetta_base
  stage: deploy
  rules:
    - if: '$CI_COMMIT_BRANCH == "${branch}" && $CI_PIPELINE_SOURCE == "push"'
  script:
    - ${execPrefix} mosetta build
    - ${execPrefix} mosetta push --no-build
`;
}

export function scaffoldCi(options: IScaffoldCiOptions): IScaffoldCiResult {
  const provider = options.provider;
  if (!CI_PROVIDERS.includes(provider)) {
    throw new Error(`Unknown CI provider "${String(provider)}": expected one of ${CI_PROVIDERS.join(', ')}.`);
  }
  const branch = validateBranch(options.branch ?? 'main');
  const packageManager = options.packageManager ?? 'pnpm';
  const files = new Map<string, string>();

  const tokenUrl = buildCiTokenUrl({ provider, project: options.project, authOrigin: options.authOrigin });

  if (provider === 'github') {
    files.set('.github/workflows/mosetta.yml', renderGithubWorkflow(branch, packageManager, options.hasPackageManager === true));
    return {
      provider,
      files,
      tokenUrl,
      secretInstructions: [
        `1. Create a CI/CD Palette token (code.edit + code.release): ${tokenUrl}`,
        '2. Copy the single-line token and add it as repository secret MOSETTA_TOKEN (Settings -> Secrets and variables -> Actions).',
      ],
    };
  }

  const gitlabPath = options.existingGitlabCi ? '.gitlab/mosetta-ci.yml' : '.gitlab-ci.yml';
  files.set(gitlabPath, renderGitlabPipeline(branch, packageManager));
  return {
    provider,
    files,
    tokenUrl,
    ...(options.existingGitlabCi ? { includeSnippet: `include:\n  - local: '${gitlabPath}'\n` } : {}),
    secretInstructions: [
      `1. Create a CI/CD Palette token (code.edit + code.release): ${tokenUrl}`,
      '2. Copy the single-line token and add it as masked CI/CD variable MOSETTA_TOKEN (Settings -> CI/CD -> Variables).',
    ],
  };
}
