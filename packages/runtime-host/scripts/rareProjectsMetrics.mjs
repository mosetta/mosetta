/**
 * Pure process-usage parsers, health-snapshot sanitizer, per-phase metric aggregators,
 * load-validity assertions, cross-profile comparison, and CSV / Markdown / JSON formatters.
 */

export function roundMetric(value, decimals = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Number(value.toFixed(decimals));
}

/**
 * Compute nearest-rank percentile in milliseconds from microsecond samples.
 * Returns `null` when no samples are present.
 */
export function computePercentileMs(microseconds, percentile) {
  if (!Array.isArray(microseconds) || microseconds.length === 0) return null;
  const sorted = microseconds.slice().sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((sorted.length * percentile) / 100) - 1));
  return roundMetric(sorted[rank] / 1000, 3);
}

/** Parse Unix `ps` CPU time strings (`MM:SS.cc`, `HH:MM:SS(.cc)`, `DD-HH:MM:SS(.cc)`) to ms. */
export function parsePsCpuTimeMs(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let days = 0;
  let rest = text;
  const dashIdx = rest.indexOf('-');
  if (dashIdx > 0) {
    days = Number(rest.slice(0, dashIdx));
    rest = rest.slice(dashIdx + 1);
    if (!Number.isFinite(days) || days < 0) return null;
  }
  const parts = rest.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const totalSec = parts.length === 3
    ? days * 86400 + nums[0] * 3600 + nums[1] * 60 + nums[2]
    : days * 86400 + nums[0] * 60 + nums[1];
  return Math.round(totalSec * 1000);
}

/** Parse output of `ps -o rss=,time= -p <pid>` into `{ rssKiB, cpuMs }`. */
export function parsePsOutput(stdout) {
  const line = String(stdout ?? '').trim().split('\n')[0]?.trim();
  if (!line) return { rssKiB: null, cpuMs: null };
  const tokens = line.split(/\s+/);
  if (tokens.length < 2) return { rssKiB: null, cpuMs: null };
  const rssKiB = Number(tokens[0]);
  return {
    rssKiB: Number.isFinite(rssKiB) && rssKiB >= 0 ? rssKiB : null,
    cpuMs: parsePsCpuTimeMs(tokens[1]),
  };
}

/** Count numeric open file descriptors (`f0`, `f1`, ...) from `lsof -p <pid> -F f`. */
export function parseLsofFdCount(stdout) {
  const text = String(stdout ?? '');
  if (!text.trim()) return null;
  let count = 0;
  for (const rawLine of text.split('\n')) {
    if (/^f\d+$/.test(rawLine.trim())) count += 1;
  }
  return count;
}

/** Parse Linux `/proc/<pid>/status` to extract `VmRSS` in KiB. */
export function parseProcStatusRssKiB(content) {
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(String(content ?? ''));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** Parse Linux `/proc/<pid>/stat` to extract total user+kernel CPU milliseconds. */
export function parseProcStatCpuMs(content, clkTck = 100) {
  const text = String(content ?? '').trim();
  const closeParen = text.lastIndexOf(')');
  if (closeParen < 0) return null;
  const fields = text.slice(closeParen + 1).trim().split(/\s+/);
  if (fields.length <= 12) return null;
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || clkTck <= 0) return null;
  return Math.round(((utime + stime) * 1000) / clkTck);
}

function pickNumbers(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Strip local filesystem paths (such as `storage.root` or `dataDir`) from `/__mosetta_vps_health__`,
 * retaining strictly numeric counters and safe status fields for NDJSON measurement artifacts.
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function sanitizeHealthSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return {};
  /** @type {Record<string, any>} */
  const src = raw;
  /** @type {Record<string, any>} */
  const sanitized = {
    ok: Boolean(src.ok),
    ready: src.ready === undefined ? undefined : Boolean(src.ready),
    version: typeof src.version === 'string' ? src.version : undefined,
    role: typeof src.role === 'string' ? src.role : undefined,
    sql: pickNumbers(src.sql),
    orchestrator: pickNumbers(src.orchestrator),
    engine: {
      ...(typeof src.engine?.engine_name === 'string' ? { engine_name: src.engine.engine_name } : {}),
      ...pickNumbers(src.engine),
    },
    storage: src.storage && typeof src.storage === 'object'
      ? { ready: Boolean(src.storage.ready) }
      : undefined,
  };
  if (src.js_sources && typeof src.js_sources === 'object') {
    sanitized.js_sources = pickNumbers(src.js_sources);
  }
  return sanitized;
}

function readNum(obj, key) {
  if (!obj || typeof obj !== 'object') return null;
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function deltaMetric(beforeObj, afterObj, key) {
  const b = readNum(beforeObj, key);
  const a = readNum(afterObj, key);
  if (b === null || a === null) return null;
  return Math.max(0, a - b);
}

function maxNullable(values) {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return valid.length > 0 ? Math.max(...valid) : null;
}

function toMiB(kib) {
  if (kib === null || kib === undefined || !Number.isFinite(kib)) return null;
  return roundMetric(kib / 1024, 3);
}

/**
 * Summarize a single raw NDJSON phase record into a flat, report-ready metrics row.
 *
 * Raw sample tuple schema (`record.samples`):
 * `[route, projectIndex, status, okFlag, coldFlag, version, latencyUs, ttfbUs, errorCode, plannedUs?, delayUs?]`
 * Dispatch time relative to the phase is plannedUs + delayUs (signed, possibly early).
 * Subtract positive delay from latency/TTFB for client-observed time after dispatch.
 */
export function summarizePhaseRecord(record) {
  const samples = Array.isArray(record.samples) ? record.samples : [];
  const durationMs = Math.max(1, Number(record.durationMs ?? record.scheduledDurationMs ?? 1));
  const durationSec = durationMs / 1000;

  const okLatencies = [];
  const okTtfbs = [];
  const renderLatencies = [];
  const dataLatencies = [];
  const coldLatencies = [];
  const warmLatencies = [];

  let okCount = 0;
  let withinSlo = 0;
  let timedOk = 0;
  let lateAfterDispatch = 0;
  let http429 = 0;
  let http503 = 0;
  let http5xx = 0;
  let http4xx = 0;
  let transportErrors = 0;
  let clientDrops = 0;
  let staleVersionErrors = 0;
  let mismatchErrors = 0;
  let v1Responses = 0;
  let v2Responses = 0;
  let coldResponses = 0;
  const hitProjects = new Set();

  const sloRenderUs = Number(record.sloMs?.render ?? 150) * 1000;
  const sloDataUs = Number(record.sloMs?.data ?? 100) * 1000;

  for (const sample of samples) {
    const [route, projectIndex, status, okFlag, coldFlag, version, latencyUs, ttfbUs, errorCode] = sample;
    hitProjects.add(projectIndex);
    if (version === 1) v1Responses += 1;
    else if (version === 2) v2Responses += 1;

    if (okFlag === 1) {
      okCount += 1;
      if (Number.isSafeInteger(sample[10])) {
        timedOk += 1;
        const budget = route === 'data' ? sloDataUs : sloRenderUs;
        if (latencyUs - Math.max(0, sample[10]) > budget) lateAfterDispatch += 1;
      }
      okLatencies.push(latencyUs);
      if (typeof ttfbUs === 'number' && Number.isFinite(ttfbUs)) okTtfbs.push(ttfbUs);
      if (route === 'data') {
        dataLatencies.push(latencyUs);
        if (latencyUs <= sloDataUs) withinSlo += 1;
      } else {
        renderLatencies.push(latencyUs);
        if (latencyUs <= sloRenderUs) withinSlo += 1;
      }
      if (coldFlag === 1) {
        coldResponses += 1;
        coldLatencies.push(latencyUs);
      } else {
        warmLatencies.push(latencyUs);
      }
      continue;
    }

    if (errorCode === 'client_drop') clientDrops += 1;
    else if (errorCode === 'transport') transportErrors += 1;
    else if (errorCode === 'stale_version') staleVersionErrors += 1;
    else if (errorCode === 'mismatch') mismatchErrors += 1;

    if (status === 429) http429 += 1;
    else if (status === 503) http503 += 1;
    else if (status >= 500) http5xx += 1;
    else if (status >= 400) http4xx += 1;
  }

  const sent = samples.length;
  const failed = sent - okCount;
  const lateResponses = okCount - withinSlo;
  const before = record.healthBefore ?? {};
  const after = record.healthAfter ?? {};
  const usageSamples = Array.isArray(record.usageSamples) ? record.usageSamples : [];
  const startUsage = record.usageStart ?? {};
  const endUsage = record.usageEnd ?? {};

  const rssStartMiB = toMiB(startUsage.rssKiB);
  const rssEndMiB = toMiB(endUsage.rssKiB);
  const rssPeakMiB = toMiB(maxNullable([startUsage.rssKiB, ...usageSamples.map((u) => u.rssKiB), endUsage.rssKiB]));
  const rssDeltaMiB = rssStartMiB !== null && rssEndMiB !== null ? roundMetric(rssEndMiB - rssStartMiB, 3) : null;

  const cpuMs = typeof startUsage.cpuMs === 'number' && typeof endUsage.cpuMs === 'number'
    ? Math.max(0, endUsage.cpuMs - startUsage.cpuMs)
    : null;

  const fdsStart = readNum(startUsage, 'descriptors');
  const fdsEnd = readNum(endUsage, 'descriptors');
  const fdsPeak = maxNullable([startUsage.descriptors, ...usageSamples.map((u) => u.descriptors), endUsage.descriptors]);

  const openDbsStart = readNum(before.sql, 'open_dbs');
  const openDbsEnd = readNum(after.sql, 'open_dbs');
  const rollout = record.rollout ?? null;
  const binary = record.binary ?? {};

  return {
    at: record.at ?? null,
    binarySha256: typeof binary.sha256 === 'string' ? binary.sha256 : null,
    binarySizeBytes: readNum(binary, 'sizeBytes'),
    binaryVersion: typeof binary.version === 'string' ? binary.version : (typeof after.version === 'string' ? after.version : null),
    profile: String(record.profile ?? record.projectCount ?? ''),
    projectCount: Number(record.projectCount ?? 0),
    seed: Number(record.seed ?? 0),
    trial: Number(record.trial ?? 0),
    phase: String(record.phase ?? ''),
    moduleMode: String(record.moduleMode ?? 'per-project'),
    sqlMode: String(record.sqlMode ?? 'read'),
    workers: readNum(record, 'workers') ?? readNum(after.engine, 'worker_threads'),
    contextMode: String(record.contextMode ?? 'warm'),
    targetRps: roundMetric(Number(record.targetRps ?? 0), 3),
    scheduledDurationMs: Number(record.scheduledDurationMs ?? durationMs),
    durationMs: roundMetric(durationMs, 3),
    uniqueProjectsHit: hitProjects.size,
    validLoad: sent > 0 && okCount > 0,

    sent,
    ok: okCount,
    failed,
    lateResponses,
    lateAfterDispatch: timedOk > 0 && timedOk === okCount ? lateAfterDispatch : null,
    errorRatePct: sent > 0 ? roundMetric((failed / sent) * 100, 3) : 0,
    okPerSec: roundMetric(okCount / durationSec, 3),
    onTimePerSec: roundMetric(withinSlo / durationSec, 3),
    withinSlo,
    onTimePct: sent > 0 ? roundMetric((withinSlo / sent) * 100, 2) : 0,
    maxScheduleLagMs: readNum(record, 'maxScheduleLagMs'),

    p50Ms: computePercentileMs(okLatencies, 50),
    p95Ms: computePercentileMs(okLatencies, 95),
    p99Ms: computePercentileMs(okLatencies, 99),
    maxMs: okLatencies.length > 0 ? roundMetric(Math.max(...okLatencies) / 1000, 3) : null,
    ttfbP95Ms: computePercentileMs(okTtfbs, 95),
    ttfbP99Ms: computePercentileMs(okTtfbs, 99),
    renderP95Ms: computePercentileMs(renderLatencies, 95),
    renderP99Ms: computePercentileMs(renderLatencies, 99),
    dataP95Ms: computePercentileMs(dataLatencies, 95),
    dataP99Ms: computePercentileMs(dataLatencies, 99),

    coldResponses,
    coldStartP95Ms: computePercentileMs(coldLatencies, 95),
    coldStartP99Ms: computePercentileMs(coldLatencies, 99),
    warmP95Ms: computePercentileMs(warmLatencies, 95),
    warmP99Ms: computePercentileMs(warmLatencies, 99),

    rssStartMiB,
    rssEndMiB,
    rssPeakMiB,
    rssDeltaMiB,
    cpuMs,
    cpuMsPerOk: cpuMs !== null && okCount > 0 ? roundMetric(cpuMs / okCount, 3) : null,
    cpuUtilPct: cpuMs !== null ? roundMetric((cpuMs / durationMs) * 100, 2) : null,

    fdsStart,
    fdsEnd,
    fdsPeak,
    fdsDelta: fdsStart !== null && fdsEnd !== null ? fdsEnd - fdsStart : null,
    descriptorSource: String(endUsage.descriptorSource ?? startUsage.descriptorSource ?? 'unavailable'),
    openDbsStart,
    openDbsEnd,
    openDbsDelta: openDbsStart !== null && openDbsEnd !== null ? openDbsEnd - openDbsStart : null,

    orchestratorColdStarts: deltaMetric(before.orchestrator, after.orchestrator, 'cold_starts'),
    orchestratorWarmHits: deltaMetric(before.orchestrator, after.orchestrator, 'warm_hits'),
    orchestratorLruEvictions: deltaMetric(before.orchestrator, after.orchestrator, 'lru_evictions'),
    warmModulesEnd: readNum(after.orchestrator, 'warm_modules'),
    contextCacheMisses: deltaMetric(before.engine, after.engine, 'context_cache_misses'),
    contextCacheHits: deltaMetric(before.engine, after.engine, 'context_cache_hits'),
    cachedContextsEnd: readNum(after.engine, 'cached_contexts'),
    codeCacheHits: deltaMetric(before.engine, after.engine, 'code_cache_hits'),
    codeCacheMisses: deltaMetric(before.engine, after.engine, 'code_cache_misses'),
    codeCacheBytesEnd: readNum(after.engine, 'code_cache_bytes'),
    sharedJsEntriesEnd: readNum(after.js_sources, 'index_entries'),
    sharedJsBytesEnd: readNum(after.js_sources, 'indexed_bytes'),

    admissionQueueWaitUs: deltaMetric(before.orchestrator, after.orchestrator, 'queue_wait_us_total'),
    admissionQueueWaitMaxUs: readNum(after.orchestrator, 'queue_wait_us_max'),
    admissionRejectedFairLimit: deltaMetric(before.orchestrator, after.orchestrator, 'rejected_fair_limit'),
    v8QueueWaitUs: deltaMetric(before.engine, after.engine, 'queue_wait_us'),
    v8IdleWhileQueuedUs: deltaMetric(before.engine, after.engine, 'idle_while_queued_us'),
    v8QueuedEnd: readNum(after.engine, 'queued_invocations'),
    v8PeakQueued: readNum(after.engine, 'peak_queued_invocations'),
    sqlQueueWaitUs: deltaMetric(before.sql, after.sql, 'scoped_queue_wait_us'),
    sqlStatementsUs: deltaMetric(before.sql, after.sql, 'scoped_statements_us'),
    sqlRejections: deltaMetric(before.sql, after.sql, 'scoped_rejections'),
    sqlCancellations: deltaMetric(before.sql, after.sql, 'scoped_cancellations'),
    clientMaxInflight: Number(record.clientMaxInflight ?? 0),

    http429,
    http503,
    http5xx,
    http4xx,
    transportErrors,
    clientDrops,
    staleVersionErrors,
    mismatchErrors,
    engineErrors: deltaMetric(before.engine, after.engine, 'total_errors'),
    sysInvocations: deltaMetric(before.orchestrator, after.orchestrator, 'sys_total'),

    v1Responses,
    v2Responses,
    rolloutTargets: rollout ? Number(rollout.targets ?? 0) : 0,
    rolloutSucceeded: rollout ? Number(rollout.succeeded ?? 0) : 0,
    rolloutFailed: rollout ? Number(rollout.failed ?? 0) : 0,
    rolloutDeployMs: rollout ? roundMetric(Number(rollout.durationMs ?? 0), 3) : null,
  };
}

/**
 * Reject empty-load (`sent === 0`), all-failed (`ok === 0`), or (in strict/smoke mode)
 * any-failure phases so broken runs never masquerade as successful measurements.
 */
export function assertPhaseLoadValid(summary, options = {}) {
  if (!summary || summary.sent <= 0) {
    throw new Error(`Phase '${String(summary?.phase ?? 'unknown')}' recorded zero scheduled requests`);
  }
  if (summary.ok <= 0) {
    throw new Error(
      `Phase '${summary.phase}' produced zero successful responses (${summary.failed}/${summary.sent} failed: drops=${summary.clientDrops}, transport=${summary.transportErrors}, 429=${summary.http429}, 503=${summary.http503}, 5xx=${summary.http5xx}, 4xx=${summary.http4xx}, stale=${summary.staleVersionErrors}, mismatch=${summary.mismatchErrors})`,
    );
  }
  if (options.requireZeroFailures && summary.failed > 0) {
    throw new Error(
      `Phase '${summary.phase}' failed ${summary.failed}/${summary.sent} requests (drops=${summary.clientDrops}, transport=${summary.transportErrors}, 429=${summary.http429}, 503=${summary.http503}, 5xx=${summary.http5xx}, 4xx=${summary.http4xx}, stale=${summary.staleVersionErrors}, mismatch=${summary.mismatchErrors})`,
    );
  }
}

/** Group phase summaries by phase name across profiles (`10`, `1000`, `10000`, ...). */
export function buildProfileComparison(summaries) {
  const byPhase = new Map();
  for (const row of summaries) {
    const list = byPhase.get(row.phase) ?? [];
    list.push(row);
    byPhase.set(row.phase, list);
  }

  const comparisons = [];
  for (const [phase, phaseRows] of byPhase.entries()) {
    const sorted = phaseRows.slice().sort((a, b) => a.projectCount - b.projectCount || a.trial - b.trial);
    const baseline = sorted[0];
    comparisons.push({
      phase,
      baselineProjectCount: baseline.projectCount,
      entries: sorted.map((row) => ({
        profile: row.profile,
        projectCount: row.projectCount,
        trial: row.trial,
        binarySha256: row.binarySha256,
        targetRps: row.targetRps,
        sent: row.sent,
        failed: row.failed,
        lateResponses: row.lateResponses,
        lateAfterDispatch: row.lateAfterDispatch,
        onTimePct: row.onTimePct,
        p95Ms: row.p95Ms,
        p99Ms: row.p99Ms,
        coldStartP95Ms: row.coldStartP95Ms,
        rssPeakMiB: row.rssPeakMiB,
        rssDeltaVsBaselineMiB: row.rssPeakMiB !== null && baseline.rssPeakMiB !== null
          ? roundMetric(row.rssPeakMiB - baseline.rssPeakMiB, 3)
          : null,
        cpuMs: row.cpuMs,
        cpuMsPerOk: row.cpuMsPerOk,
        fdsPeak: row.fdsPeak,
        openDbsEnd: row.openDbsEnd,
        contextCacheMisses: row.contextCacheMisses,
        orchestratorColdStarts: row.orchestratorColdStarts,
        admissionQueueWaitUs: row.admissionQueueWaitUs,
        v8QueueWaitUs: row.v8QueueWaitUs,
        sqlQueueWaitUs: row.sqlQueueWaitUs,
        p95RatioVsBaseline: row.p95Ms !== null && baseline.p95Ms !== null && baseline.p95Ms > 0
          ? roundMetric(row.p95Ms / baseline.p95Ms, 3)
          : null,
      })),
    });
  }
  return comparisons;
}

export const CSV_COLUMNS = Object.freeze([
  'binarySha256',
  'binaryVersion',
  'profile',
  'projectCount',
  'seed',
  'trial',
  'phase',
  'moduleMode',
  'sqlMode',
  'workers',
  'contextMode',
  'targetRps',
  'durationMs',
  'uniqueProjectsHit',
  'validLoad',
  'sent',
  'ok',
  'failed',
  'lateResponses',
  'errorRatePct',
  'okPerSec',
  'onTimePerSec',
  'onTimePct',
  'maxScheduleLagMs',
  'p50Ms',
  'p95Ms',
  'p99Ms',
  'maxMs',
  'ttfbP95Ms',
  'coldResponses',
  'coldStartP95Ms',
  'coldStartP99Ms',
  'warmP95Ms',
  'rssStartMiB',
  'rssEndMiB',
  'rssPeakMiB',
  'rssDeltaMiB',
  'cpuMs',
  'cpuMsPerOk',
  'cpuUtilPct',
  'fdsStart',
  'fdsEnd',
  'fdsPeak',
  'fdsDelta',
  'descriptorSource',
  'openDbsStart',
  'openDbsEnd',
  'openDbsDelta',
  'orchestratorColdStarts',
  'orchestratorWarmHits',
  'orchestratorLruEvictions',
  'warmModulesEnd',
  'contextCacheMisses',
  'contextCacheHits',
  'cachedContextsEnd',
  'admissionQueueWaitUs',
  'admissionQueueWaitMaxUs',
  'admissionRejectedFairLimit',
  'v8QueueWaitUs',
  'v8IdleWhileQueuedUs',
  'v8PeakQueued',
  'sqlQueueWaitUs',
  'sqlStatementsUs',
  'sqlRejections',
  'sqlCancellations',
  'clientMaxInflight',
  'http429',
  'http503',
  'http5xx',
  'http4xx',
  'transportErrors',
  'clientDrops',
  'staleVersionErrors',
  'mismatchErrors',
  'engineErrors',
  'sysInvocations',
  'v1Responses',
  'v2Responses',
  'rolloutTargets',
  'rolloutSucceeded',
  'rolloutFailed',
  'rolloutDeployMs',
  'lateAfterDispatch',
]);

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (text.includes(',') || text.includes('"') || text.includes('\n')) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function formatCsvRow(summary) {
  return CSV_COLUMNS.map((col) => escapeCsvCell(summary[col])).join(',');
}

export function formatCsvReport(summaries) {
  return `${[CSV_COLUMNS.join(','), ...summaries.map(formatCsvRow)].join('\n')}\n`;
}

function fmtCell(value, suffix = '') {
  if (value === null || value === undefined || value === '') return 'n/a';
  return `${value}${suffix}`;
}

export function formatMarkdownReport(summaries, comparisons = buildProfileComparison(summaries)) {
  const uniqueHashes = [...new Set(summaries.map((s) => s.binarySha256).filter(Boolean))];
  const buildLine = uniqueHashes.length > 0
    ? `Binary SHA-256: ${uniqueHashes.map((h) => `\`${h}\``).join(', ')}`
    : 'Binary SHA-256: `n/a`';

  const lines = [
    '# PM-0186 Rare-Project Runtime Report',
    '',
    buildLine,
    '',
    '## Per-Phase Summary',
    '',
    '| Profile | Phase | RPS | Sent | Failed | Drops | Late | Late after dispatch | On-time % | p95 ms | p99 ms | Cold p95 ms | RSS peak MiB | CPU ms | FDs peak | Open DBs | Cold misses | Queue us (adm/v8/sql) | v2 / stale |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|',
  ];

  for (const r of summaries) {
    const queues = `${fmtCell(r.admissionQueueWaitUs)}/${fmtCell(r.v8QueueWaitUs)}/${fmtCell(r.sqlQueueWaitUs)}`;
    lines.push(
      `| ${r.profile} | ${r.phase} | ${fmtCell(r.targetRps)} | ${r.sent} | ${r.failed} | ${r.clientDrops} | ${r.lateResponses} | ${fmtCell(r.lateAfterDispatch)} | ${fmtCell(r.onTimePct, '%')} | ${fmtCell(r.p95Ms)} | ${fmtCell(r.p99Ms)} | ${fmtCell(r.coldStartP95Ms)} | ${fmtCell(r.rssPeakMiB)} | ${fmtCell(r.cpuMs)} | ${fmtCell(r.fdsPeak)} | ${fmtCell(r.openDbsEnd)} | ${fmtCell(r.contextCacheMisses)} | ${queues} | ${r.v2Responses}/${r.staleVersionErrors} |`,
    );
  }

  lines.push('', '## Cross-Profile Comparison by Phase', '');
  for (const comp of comparisons) {
    lines.push(`### Phase: \`${comp.phase}\` (baseline: ${comp.baselineProjectCount} projects)`, '');
    lines.push('| Projects | Sent | Failed | Late | Late after dispatch | On-time % | p95 ms | p95 ratio | p99 ms | RSS peak MiB | RSS delta MiB | CPU ms | FDs peak | Open DBs | Cold starts (orch/v8) |');
    lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const e of comp.entries) {
      lines.push(
        `| ${e.projectCount} | ${e.sent} | ${e.failed} | ${e.lateResponses} | ${fmtCell(e.lateAfterDispatch)} | ${fmtCell(e.onTimePct, '%')} | ${fmtCell(e.p95Ms)} | ${fmtCell(e.p95RatioVsBaseline, 'x')} | ${fmtCell(e.p99Ms)} | ${fmtCell(e.rssPeakMiB)} | ${fmtCell(e.rssDeltaVsBaselineMiB)} | ${fmtCell(e.cpuMs)} | ${fmtCell(e.fdsPeak)} | ${fmtCell(e.openDbsEnd)} | ${fmtCell(e.orchestratorColdStarts)}/${fmtCell(e.contextCacheMisses)} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## Scope & Caveats',
    '',
    '- Local loopback HTTP harness against native `mosetta-rt` with zero `sys:*` roles, zero TLS/ACME certificates, and zero public services.',
    '- Open-loop arrival timestamps include client scheduling lag; dropped (`clientDrops`, `transportErrors`) and late (`lateResponses`) requests reduce `onTimePct` (computed against all `sent` requests).',
    '- RSS/CPU/FD metrics are sampled at phase boundaries (and periodic intervals during longer phases); FD source is `/proc/<pid>/fd` on Linux and `lsof` on macOS.',
    '- Results represent observed behavior on this local host profile and do not extrapolate directly to a 24-hour multi-node VPS soak without target-hardware runs.',
    '',
  );

  return lines.join('\n');
}

export function formatJsonReport(summaries, comparisons = buildProfileComparison(summaries)) {
  const binaries = [...new Set(summaries.map((s) => s.binarySha256).filter(Boolean))];
  return `${JSON.stringify({ generatedAt: new Date().toISOString(), binarySha256s: binaries, phases: summaries, comparisons }, null, 2)}\n`;
}
