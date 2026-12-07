// Human-readable Markdown formatter for the UI scenario registry coverage report.

export function formatMarkdownReport(report) {
  const { meta, surfaces, cases, execution, errors } = report;
  const lines = [
    '# UI Scenario Registry & Coverage Report',
    '',
    `- **Mode:** \`${meta.mode}\``,
    `- **Target:** \`${meta.target}\``,
    ...(meta.sha ? [`- **Revision:** \`${meta.sha}\``] : []),
    `- **Generated:** ${meta.generatedAt}`,
    '',
    '## Summary',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Surfaces covered (\`@ui-surface\`, excl. \`none\`) | **${surfaces.covered}/${surfaces.total}** (${surfaces.ignoredCount} explicit \`none\`) |`,
    `| Scenarios described (\`@ui-case\`) | **${cases.total}** (${cases.browserRequired} require \`[browser]\`) |`,
    `| Automated (\`A/N\`) | **${cases.automated}/${cases.total}** |`,
    `| Automated — jsdom | **${cases.jsdomAutomated}/${cases.total}** |`,
    `| Automated — browser (Playwright) | **${cases.browserAutomated}/${cases.total}** |`,
    `| Passed (\`B/N\`) | **${execution.passed.total}/${cases.total}** (jsdom: ${execution.passed.jsdom}/${cases.total}, browser: ${execution.passed.browser}/${cases.total}) |`,
    `| Failed | **${execution.failed.total}** (jsdom: ${execution.failed.jsdom}, browser: ${execution.failed.browser}) |`,
    `| Skipped (never counted in B/N) | **${execution.skipped.total}** (jsdom: ${execution.skipped.jsdom}, browser: ${execution.skipped.browser}) |`,
    `| Not run / blocked | **${execution.notRun.total}** (jsdom: ${execution.notRun.jsdom}, browser: ${execution.notRun.browser}) |`,
    '',
  ];

  if (surfaces.uncovered.length > 0) {
    lines.push('## Surfaces With 0 Cases', '');
    for (const surface of surfaces.uncovered) {
      lines.push(`- \`${surface.id}\` (\`${surface.file}\`) — ${surface.description}`);
    }
    lines.push('');
  } else {
    lines.push('## Surfaces With 0 Cases', '', '_None — every declared surface has at least one `@ui-case`._', '');
  }

  if (execution.failed.ids.length > 0) {
    lines.push('## Failed Scenarios', '');
    for (const id of execution.failed.ids) lines.push(`- \`${id}\``);
    lines.push('');
  }

  if (execution.skipped.ids.length > 0) {
    lines.push('## Skipped Scenarios', '');
    for (const id of execution.skipped.ids) lines.push(`- \`${id}\``);
    lines.push('');
  }

  if (execution.hasReports && execution.notRun.ids.length > 0) {
    lines.push('## Not-Run Scenarios', '');
    for (const id of execution.notRun.ids) lines.push(`- \`${id}\``);
    lines.push('');
  }

  if (errors.length > 0) {
    lines.push('## Validation Errors', '');
    for (const err of errors) {
      lines.push(`- **[${err.code}]** \`${err.file}:${err.line}\` — ${err.message}`);
    }
    lines.push('');
  }

  lines.push('## Surfaces Breakdown', '', '| Surface | Cases | File |', '| --- | ---: | --- |');
  for (const s of surfaces.list) {
    lines.push(`| \`${s.id}\` | ${s.caseCount} | \`${s.file}\` |`);
  }
  lines.push('');

  return lines.join('\n');
}
