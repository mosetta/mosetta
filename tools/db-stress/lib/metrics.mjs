/**
 * Metrics aggregation, percentile calculation, error classification, and Markdown reporting
 * for PM-0096 database load & chaos scenarios.
 */

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[idx] * 100) / 100;
}

export function pct(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 10_000) / 100;
}

/**
 * Classifies an HTTP/DB outcome into canonical stress-test buckets.
 */
export function classifyOutcome({ status = 0, logicalConflict = false, errorText = '', staleRead = false }) {
  const lower = String(errorText ?? '').toLowerCase();
  const flags = [];
  if (lower.includes('sqlite_busy') || lower.includes('database is locked') || lower.includes('sqlite_locked')) {
    flags.push('SQLITE_BUSY');
  }
  if (lower.includes('d1_error') || lower.includes('overloaded') || lower.includes('too many sql variables') || lower.includes('too many bound parameters')) {
    flags.push('D1_LIMIT');
  }
  if (lower.includes('too_large') || lower.includes('payload too large') || status === 413) {
    flags.push('PAYLOAD_LIMIT');
  }
  if (lower.includes('code: 13') || lower.includes('logger closed') || lower.includes('deallocated')) {
    flags.push('GRPC_CODE_13');
  }
  if (lower.includes('namespace') && lower.includes("doesn't exist")) {
    flags.push('NAMESPACE_NOT_FOUND');
  }
  if (lower.includes('identity_unavailable')) {
    flags.push('IDENTITY_UNAVAILABLE');
  }
  if (staleRead) {
    flags.push('STALE_READ');
  }

  let bucket;
  if (status === 0) bucket = 'network';
  else if (logicalConflict || status === 409) bucket = '409';
  else if (status >= 200 && status < 300) bucket = '2xx';
  else if (status === 404) bucket = '404';
  else if (status === 429) bucket = '429';
  else if (status >= 500) bucket = '5xx';
  else bucket = '4xx_other';

  return { bucket, flags };
}

export class MetricsCollector {
  constructor(name) {
    this.name = name;
    this.samples = [];
  }

  record(sample) {
    const durationMs = Math.max(0, Math.round(Number(sample.durationMs ?? 0) * 100) / 100);
    const status = Number(sample.status ?? 0);
    const { bucket, flags } = classifyOutcome({
      status,
      logicalConflict: Boolean(sample.logicalConflict),
      errorText: sample.errorText ?? '',
      staleRead: Boolean(sample.staleRead),
    });
    const entry = {
      durationMs,
      status,
      bucket,
      flags,
      ...(sample.code ? { code: sample.code } : {}),
      ...(sample.node ? { node: sample.node } : {}),
      ...(sample.cfRay ? { cfRay: sample.cfRay } : {}),
      ...(sample.serverTiming ? { serverTiming: sample.serverTiming } : {}),
      ...(sample.staleRead ? { staleRead: true } : {}),
      ...(sample.errorText ? { errorText: String(sample.errorText).slice(0, 240) } : {}),
    };
    this.samples.push(entry);
    return entry;
  }

  summarize() {
    const total = this.samples.length;
    const durations = this.samples.map((s) => s.durationMs).sort((a, b) => a - b);
    const counts = {
      '2xx': 0,
      409: 0,
      404: 0,
      429: 0,
      '4xx_other': 0,
      '5xx': 0,
      network: 0,
    };
    const flagCounts = {};
    const nodeCounts = {};
    const errorExamples = [];

    for (const s of this.samples) {
      counts[s.bucket] = (counts[s.bucket] ?? 0) + 1;
      for (const flag of s.flags) {
        flagCounts[flag] = (flagCounts[flag] ?? 0) + 1;
      }
      if (s.node) {
        nodeCounts[s.node] = (nodeCounts[s.node] ?? 0) + 1;
      }
      if ((s.bucket === '5xx' || s.bucket === 'network' || s.flags.includes('SQLITE_BUSY') || s.flags.includes('D1_LIMIT')) && errorExamples.length < 5) {
        errorExamples.push({
          status: s.status,
          code: s.code ?? null,
          flags: s.flags,
          durationMs: s.durationMs,
          errorText: s.errorText ?? '',
        });
      }
    }

    return {
      name: this.name,
      total,
      latencyMs: {
        min: durations[0] ?? 0,
        p50: percentile(durations, 50),
        p95: percentile(durations, 95),
        p99: percentile(durations, 99),
        max: durations[durations.length - 1] ?? 0,
      },
      counts,
      ratesPct: {
        ok2xx: pct(counts['2xx'], total),
        conflict409: pct(counts['409'], total),
        notFound404: pct(counts['404'], total),
        throttled429: pct(counts['429'], total),
        other4xx: pct(counts['4xx_other'], total),
        error5xx: pct(counts['5xx'], total),
        networkErr: pct(counts.network, total),
      },
      flagCounts,
      nodeCounts,
      errorExamples,
    };
  }
}

/**
 * Renders a concise Markdown comparison table across all recorded scenario runs.
 */
export function renderMarkdownReport(report) {
  const lines = [
    '# DB Stress & Chaos Report (PM-0096)',
    '',
    `- **Started:** \`${report.startedAt}\``,
    `- **Finished:** \`${report.finishedAt}\``,
    `- **Total duration:** \`${report.durationMs} ms\``,
    `- **Overall status:** \`${report.passed ? 'PASS' : 'FINDINGS / FAIL'}\``,
    '',
    '## Summary Table',
    '',
    '| Scenario | Target | Metric | Total | p50 (ms) | p95 (ms) | p99 (ms) | 2xx % | 409 % | 5xx+Net % | Findings / Thresholds |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ];

  for (const run of report.runs) {
    const metricsList = run.metrics ?? [];
    if (!metricsList.length) {
      lines.push(
        `| ${run.scenario} | \`${run.target}\` | summary | - | - | - | - | - | - | - | ${(run.findings ?? [run.status]).join('; ')} |`,
      );
      continue;
    }
    for (const m of metricsList) {
      const errPct = Math.round(((m.ratesPct.error5xx ?? 0) + (m.ratesPct.networkErr ?? 0)) * 100) / 100;
      const flags = Object.entries(m.flagCounts ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      const notes = [flags, ...(run.findings ?? [])].filter(Boolean).join('; ') || 'clean';
      lines.push(
        `| ${run.scenario} | \`${run.target}\` | \`${m.name}\` | ${m.total} | ${m.latencyMs.p50} | ${m.latencyMs.p95} | ${m.latencyMs.p99} | ${m.ratesPct.ok2xx}% | ${m.ratesPct.conflict409}% | ${errPct}% | ${notes.slice(0, 140)} |`,
      );
    }
  }

  if (report.thresholds?.length) {
    lines.push('', '## Detected Thresholds & Degradation Points', '');
    for (const item of report.thresholds) {
      lines.push(`- **${item.scenario} (${item.target}):** ${item.summary}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
