/**
 * Classifies changed files in a mosetta PR, pushes palette drafts to stage-cf and stage-vps,
 * and produces a Markdown comment body (or empty body if neither palettes nor host layers changed).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const COMMENT_MARKER = '<!-- mosetta-draft-preview -->';

const DRAFT_PALETTES = [
  { name: '@mosetta/cabinet', project: 'cabinet', root: 'apps/cabinet', prefixes: ['apps/cabinet/'] },
  { name: '@mosetta/docs', project: 'docs', root: 'apps/docs', prefixes: ['apps/docs/'] },
];

const PLATFORM_BUNDLE_PREFIXES = [
  'apps/platform/',
  'packages/editor/',
  'packages/ui-kit-react/',
  'packages/blog-kit/',
  'packages/i18n-kit/',
];

const HOST_LAYER_PREFIXES = [
  'apps/api/',
  'apps/builder/',
  'deploy/vps/',
  'packages/core/',
  'packages/di/',
  'packages/runtime/',
  'packages/react/',
  'packages/router/',
  'packages/server/',
  'packages/server-action/',
  'packages/stores/',
  'packages/content/',
  'packages/settings/',
  'packages/identity/',
  'packages/build/',
  'packages/cli/',
  'packages/framework/',
  'packages/dev-runtime/',
  'packages/vps/',
  'packages/workerd/',
  'packages/sqlite-http/',
  'packages/s3-media/',
  'packages/cluster-nats/',
  'packages/tenancy/',
  'packages/host-platform/',
  'packages/auth-service/',
  'packages/media/',
  'packages/services/',
  'packages/telemetry/',
];

function buildTargets() {
  const cfDomain = (process.env.STAGE_CF_DOMAIN || 'mosetta.dev').trim();
  const vpsDomain = (process.env.STAGE_VPS_DOMAIN || 'mosetta.link').trim();
  return [
    {
      id: 'stage-cf',
      label: `\`stage-cf\` (\`${cfDomain}\`)`,
      target: 'stage',
      cabinet: `https://platform.${cfDomain}`,
      api: `https://api.${cfDomain}`,
      tokenEnv: 'MOSETTA_TOKEN_STAGE_CF',
      authOrigins: [`https://platform.${cfDomain}`, `https://api.${cfDomain}`],
    },
    {
      id: 'stage-vps',
      label: `\`stage-vps\` (\`${vpsDomain}\`)`,
      target: 'stage-vps',
      cabinet: `https://platform.${vpsDomain}`,
      api: `https://api.${vpsDomain}`,
      tokenEnv: 'MOSETTA_TOKEN_STAGE_VPS',
      authOrigins: [`https://platform.${vpsDomain}`, `https://api.${vpsDomain}`],
    },
  ];
}

export function classifyChanges(changedFiles) {
  const palettes = DRAFT_PALETTES.filter((palette) =>
    changedFiles.some((file) => palette.prefixes.some((prefix) => file.startsWith(prefix))),
  );

  const platformAreas = [...new Set(
    changedFiles
      .map((file) => PLATFORM_BUNDLE_PREFIXES.find((prefix) => file.startsWith(prefix)))
      .filter(Boolean)
      .map((prefix) => prefix.replace(/\/$/, '')),
  )].sort();

  const hostAreas = [...new Set(
    changedFiles
      .map((file) => HOST_LAYER_PREFIXES.find((prefix) => file.startsWith(prefix)))
      .filter(Boolean)
      .map((prefix) => prefix.replace(/\/$/, '')),
  )].sort();

  return { palettes, platformAreas, hostAreas };
}

function listChangedFiles(baseSha, headSha) {
  const output = execFileSync('git', ['diff', '--name-only', `${baseSha}...${headSha}`], {
    encoding: 'utf8',
  });
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

function pushPaletteDraft(palette, stageTarget, pr) {
  const token = process.env[stageTarget.tokenEnv]?.trim() || '';
  if (!token) {
    return { status: 'skipped', detail: `secret \`${stageTarget.tokenEnv}\` not configured` };
  }

  const cliBin = path.resolve('packages/cli/bin/mosetta.mjs');
  const targetPath = `palettes/${palette.name}`;
  try {
    const stdout = execFileSync(
      process.execPath,
      [
        cliBin,
        'push',
        '--draft',
        '--root',
        palette.root,
        '--target',
        stageTarget.target,
        '--cabinet',
        stageTarget.cabinet,
        '--api',
        stageTarget.api,
        '--target-path',
        targetPath,
        '--project',
        palette.project,
        ...stageTarget.authOrigins.flatMap((origin) => ['--auth-origin', origin]),
        '--channel',
        `pr-${pr.number}`,
        '--source',
        'github-pr',
        '--title',
        pr.title,
        '--url',
        pr.url,
        '--json',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          MOSETTA_TOKEN: token,
          MOSETTA_CABINET: stageTarget.cabinet,
          MOSETTA_API: stageTarget.api,
          MOSETTA_TARGET: targetPath,
          MOSETTA_PROJECT: palette.project,
          MOSETTA_AUTH_ORIGINS: stageTarget.authOrigins.join(','),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const jsonLine = stdout.trim().split('\n').reverse().find((line) => line.trim().startsWith('{')) ?? stdout;
    const parsed = JSON.parse(jsonLine);
    return {
      status: 'ok',
      draft: parsed.draft,
      version: parsed.version,
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
      look: typeof parsed.look === 'string' ? parsed.look : '',
    };
  } catch (caught) {
    const stderr = caught && typeof caught === 'object' && 'stderr' in caught ? String(caught.stderr ?? '') : '';
    const message = (stderr.trim().split('\n').pop() || (caught instanceof Error ? caught.message : String(caught))).slice(0, 180);
    return { status: 'error', detail: message };
  }
}

function formatCell(result) {
  if (result.status === 'ok') {
    const link = result.look ? `[Open preview](${result.look})` : `\`${result.draft}\``;
    return `${link} (\`${result.version}\`)`;
  }
  if (result.status === 'skipped') return `Skipped (${result.detail})`;
  return `Failed: ${result.detail}`;
}

export function renderComment({ palettes, platformAreas, hostAreas, results, targets = buildTargets() }) {
  if (palettes.length === 0 && platformAreas.length === 0 && hostAreas.length === 0) {
    return '';
  }

  const lines = [COMMENT_MARKER, '### Mosetta Staging Preview', ''];

  if (palettes.length > 0) {
    lines.push(`| Palette | ${targets[0].label} | ${targets[1].label} |`);
    lines.push('| --- | --- | --- |');
    for (const palette of palettes) {
      const cf = results.get(`${palette.name}:stage-cf`);
      const vps = results.get(`${palette.name}:stage-vps`);
      lines.push(`| \`${palette.name}\` | ${formatCell(cf)} | ${formatCell(vps)} |`);
    }
    lines.push('');
  }

  if (platformAreas.length > 0) {
    lines.push('> [!NOTE]');
    lines.push(`> **Platform bundle / kits changed:** ${platformAreas.map((a) => `\`${a}\``).join(', ')}.`);
    lines.push('> `apps/platform` cannot use `--draft` channels; it is rolled out automatically to `stage-cf` and `stage-vps` right after merge to `main`.');
    lines.push('');
  }

  if (hostAreas.length > 0) {
    lines.push('> [!IMPORTANT]');
    lines.push(`> **Layer 1 / Layer 2 or host services changed:** ${hostAreas.map((a) => `\`${a}\``).join(', ')}.`);
    lines.push('> Palette draft links above run on the currently deployed host and **do not reflect** runtime/host changes until deployed. Verify via CI `Test gate` (or trigger `Deploy stages` workflow manually for this branch), then verify live on both stages after merge to `main`.');
    lines.push('');
  }

  return lines.join('\n');
}

function main() {
  const baseSha = process.env.PR_BASE_SHA || '';
  const headSha = process.env.PR_HEAD_SHA || 'HEAD';
  const outPath = process.env.PREVIEW_BODY_PATH || '.mosetta-pr-preview.md';
  const pr = {
    number: process.env.PR_NUMBER || '0',
    title: process.env.PR_TITLE || '',
    url: process.env.PR_URL || '',
  };

  const targets = buildTargets();
  const changedFiles = baseSha ? listChangedFiles(baseSha, headSha) : [];
  const { palettes, platformAreas, hostAreas } = classifyChanges(changedFiles);
  const results = new Map();

  for (const palette of palettes) {
    for (const stageTarget of targets) {
      const res = pushPaletteDraft(palette, stageTarget, pr);
      results.set(`${palette.name}:${stageTarget.id}`, res);
      console.log(`[pr-preview] ${palette.name} -> ${stageTarget.id}: ${res.status}${res.detail ? ` (${res.detail})` : ''}`);
    }
  }

  const body = renderComment({ palettes, platformAreas, hostAreas, results, targets });
  fs.writeFileSync(outPath, body, 'utf8');
  console.log(`[pr-preview] palettes=${palettes.length} platform=${platformAreas.length} host=${hostAreas.length} commentBytes=${body.length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
