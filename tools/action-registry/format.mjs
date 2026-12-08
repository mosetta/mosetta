// Markdown and JSON report formatter for the ServerAction & backend endpoint registry.
import { REQUIRED_CLASSES } from './parser.mjs';

export function buildActionReport(scan, meta = {}) {
  return {
    meta: {
      generatedAt: new Date().toISOString(),
      ...meta,
    },
    ok: scan.ok,
    serverFiles: scan.serverFiles,
    declarationsCount: scan.declarationsCount,
    summary: {
      total: scan.actions.total,
      covered: scan.actions.covered,
      uncovered: scan.actions.uncovered,
      coveragePct: scan.actions.total > 0
        ? Number(((scan.actions.covered / scan.actions.total) * 100).toFixed(2))
        : 100,
      classes: scan.actions.classes,
      levels: scan.actions.levels,
    },
    actions: scan.actions.items.map((a) => ({
      id: a.id,
      repo: a.repo,
      file: a.file,
      line: a.line,
      description: a.description,
      classes: a.classes,
      requiresE2e: a.classes.includes('e2e'),
      testCount: a.refs.length,
      testKinds: [...new Set(a.refs.map((r) => r.kind))].sort(),
      tests: a.refs.map((r) => `${r.file}:${r.line}`),
    })),
    errors: scan.errors,
  };
}

export function formatActionMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# ServerAction & Backend API Registry Report',
    '',
    `- **Mode:** \`${report.meta.mode ?? 'mosetta'}\``,
    `- **SHA:** \`${report.meta.sha ?? 'unknown'}\``,
    `- **Declared actions covered:** **${s.covered}/${s.total}** (${s.coveragePct}%)`,
    `- **Coverage by level:** \`unit\`: ${s.levels.unit}/${s.total}, \`integration\`: ${s.levels.integration}/${s.total}, \`e2e\`: ${s.levels.e2e}/${s.total} (\`[e2e]\` required: ${s.levels.e2eRequiredCovered}/${s.levels.e2eRequired})`,
    `- **Decorated declarations:** ${report.declarationsCount} across ${report.serverFiles.length} \`*.server.ts\` entrypoints`,
    `- **Scenario classes:** ${REQUIRED_CLASSES.map((c) => `\`${c}\`: ${s.classes[c]}/${s.total}`).join(', ')}`,
    '',
    '| Action ID | Repo | Classes | Tests | File |',
    '|---|---|---|---|---|',
  ];
  for (const a of report.actions) {
    lines.push(
      `| \`${a.id}\` | ${a.repo} | ${a.classes.join(', ')} | ${a.testCount} (${a.testKinds.join(', ') || 'none'}) | \`${a.file}:${a.line}\` |`,
    );
  }
  if (report.errors.length > 0) {
    lines.push('', '## Errors', '');
    for (const err of report.errors) {
      lines.push(`- \`[${err.code}]\` \`${err.file}:${err.line}\` — ${err.message}`);
    }
  }
  return lines.join('\n');
}
