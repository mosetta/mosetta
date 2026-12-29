#!/usr/bin/env node
/**
 * PM-0187 Stage 1: offline shadow replay of project-pool concurrency & per-thread cache limits
 * on recorded PM-0186 NDJSON telemetry (zero traffic impact, no server changes).
 *
 * Example:
 *   node packages/runtime-host/scripts/replayRuntimeLimits.mjs \
 *     --concurrency 64:16:96:4 --cache-per-thread 32:16:64:4 \
 *     --rss-limit-mib 256 --system-threads auto <pm0186-run.ndjson>
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { summarizePhaseRecord } from './rareProjectsMetrics.mjs';

const CAUSAL_CAVEAT = 'Offline shadow replay on recorded telemetry without closed-loop traffic feedback; recommendations do not prove causal throughput or latency gain.';
const isFin = (v) => typeof v === 'number' && Number.isFinite(v);
const isIntMin = (v, min) => typeof v === 'number' && Number.isInteger(v) && v >= min;
const isReplicaRole = (r) => typeof r === 'string' && (r.toLowerCase() === 'worker' || r.toLowerCase() === 'replica');
const isReplicaHealthy = (st) => Boolean(st && typeof st === 'object' && st.draining === false && st.storageReady === true && st.replicationSynced === true);

function validateKnob(name, k, unit) {
  if (![k.fixed, k.min, k.max, k.step].every((n) => isIntMin(n, 1)) || k.min > k.fixed || k.fixed > k.max) {
    throw new Error(`Invalid ${name} bounds (require integer 1 <= min <= fixed <= max and step >= 1)`);
  }
  if (k.max > k.min && k.step > k.max - k.min) throw new Error(`Invalid ${name} step (must be <= max - min)`);
  return { fixed: k.fixed, min: k.min, max: k.max, step: k.step, unit };
}

function parseSystemThreadsValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (raw === 'auto' || raw === 'dynamic') return raw;
  if (isIntMin(raw, 1)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return isIntMin(n, 1) ? n : Number.NaN;
  }
  return Number.NaN;
}

/** Validate explicit operator bounds for adjustable project-pool limits without guessing RAM ceilings. */
export function resolveReplayConfig(o = {}) {
  const projectConcurrency = validateKnob('projectConcurrency', { fixed: 64, min: 64, max: 64, step: 4, ...(o.projectConcurrency ?? {}) }, 'project_inflight_slots');
  const cacheContextsPerThread = validateKnob('cacheContextsPerThread', { fixed: 32, min: 32, max: 32, step: 4, ...(o.cacheContextsPerThread ?? {}) }, 'contexts_per_project_thread');
  const rssLimitMiB = o.rssLimitMiB == null ? null : Number(o.rssLimitMiB);
  if (rssLimitMiB !== null && (!isFin(rssLimitMiB) || rssLimitMiB <= 0)) throw new Error(`Invalid rssLimitMiB: ${String(o.rssLimitMiB)}`);
  const sysInflight = Number(o.systemReserve?.inflight ?? 32);
  const sysThreads = parseSystemThreadsValue(o.systemReserve?.threads);
  if (!isIntMin(sysInflight, 1)) throw new Error(`Invalid systemReserve.inflight: ${String(sysInflight)}`);
  if (Number.isNaN(sysThreads)) throw new Error(`Invalid systemReserve.threads: ${String(o.systemReserve?.threads)}`);
  const enterMemRatio = Number(o.enterMemRatio ?? 0.85);
  const exitMemRatio = Number(o.exitMemRatio ?? 0.70);
  const cpuHeadroomMaxPct = Number(o.cpuHeadroomMaxPct ?? 70);
  const cpuHighPct = Number(o.cpuHighPct ?? 90);
  const minSamples = Number(o.minSamples ?? 20);
  const confirmWindows = Number(o.confirmWindows ?? 2);
  const cooldownMs = Number(o.cooldownMs ?? 5000);
  const maxMissingBeforeRollback = Number(o.maxMissingBeforeRollback ?? 2);
  const rollbackOnErrorRatePct = Number(o.rollbackOnErrorRatePct ?? 5);
  const minQueueUsPerReq = Number(o.minQueueUsPerReq ?? 2000);
  if (!(isFin(exitMemRatio) && isFin(enterMemRatio) && exitMemRatio > 0 && exitMemRatio < enterMemRatio && enterMemRatio <= 1)) throw new Error('Invalid memory hysteresis ratios');
  if (!(isFin(cpuHeadroomMaxPct) && isFin(cpuHighPct) && cpuHeadroomMaxPct > 0 && cpuHeadroomMaxPct < cpuHighPct && cpuHighPct <= 100)) throw new Error('Invalid CPU thresholds');
  if (!isIntMin(minSamples, 1) || !isIntMin(confirmWindows, 1) || !isIntMin(maxMissingBeforeRollback, 1)) throw new Error('Invalid integer window parameters');
  if (!isFin(cooldownMs) || cooldownMs < 0 || !isFin(rollbackOnErrorRatePct) || rollbackOnErrorRatePct <= 0 || !isFin(minQueueUsPerReq) || minQueueUsPerReq <= 0) {
    throw new Error('Invalid numeric threshold parameters');
  }
  return {
    projectConcurrency, cacheContextsPerThread, rssLimitMiB, enterMemRatio, exitMemRatio, cpuHeadroomMaxPct, cpuHighPct,
    minSamples, confirmWindows, cooldownMs, maxMissingBeforeRollback, rollbackOnErrorRatePct, minQueueUsPerReq,
    systemReserve: { inflight: sysInflight, threads: sysThreads, unit: 'system_inflight_slots_and_threads' },
  };
}

function projectLaneCount(workers, sysThreads) {
  if (!isIntMin(workers, 1)) return null;
  if (workers < 2) return 1;
  if (sysThreads === 'dynamic') return null;
  if (sysThreads === 'auto') return workers - Math.floor(workers / 2);
  return isIntMin(sysThreads, 1) && sysThreads < workers ? workers - sysThreads : null;
}

function readReplicaReadyCount(raw) {
  const peers = raw.healthAfter?.balancer;
  if (Array.isArray(peers)) {
    const replicas = peers.filter((p) => p && isReplicaRole(p.role ?? p.state?.role));
    if (replicas.length > 0) return replicas.filter((p) => p.healthy === true && isReplicaHealthy(p.state)).length;
  }
  const st = raw.healthAfter?.nodeState;
  if (st && isReplicaRole(st.role ?? raw.healthAfter?.role)) return isReplicaHealthy(st) ? 1 : 0;
  return null;
}

function isNodeNotReady(raw) {
  const h = raw.healthAfter;
  return raw.nodeReady === false || h?.ready === false || h?.nodeState?.draining === true
    || h?.storage?.ready === false || h?.nodeState?.storageReady === false;
}

function toObservation(raw) {
  const s = Array.isArray(raw.samples) ? summarizePhaseRecord(raw) : raw;
  const parsedSplit = parseSystemThreadsValue(raw.systemThreads ?? raw.system);
  return {
    s, replicaReadyCount: readReplicaReadyCount(raw), nodeNotReady: isNodeNotReady(raw),
    reportedSystemThreads: Number.isNaN(parsedSplit) ? 'invalid' : parsedSplit,
    restartedFlag: raw.restarted === true, operatorRollback: raw.operatorRollback === true,
    metricsMissingFlag: raw.metricsMissing === true || raw.healthAfter?.ok === false,
    beforeCold: raw.healthBefore?.orchestrator?.cold_starts, afterCold: raw.healthAfter?.orchestrator?.cold_starts,
    beforeMiss: raw.healthBefore?.engine?.context_cache_misses, afterMiss: raw.healthAfter?.engine?.context_cache_misses,
    startCpu: raw.usageStart?.cpuMs, endCpu: raw.usageEnd?.cpuMs,
  };
}

function detectReset(obs, prev) {
  if (!prev) return { restarted: false, timeReordered: false };
  const { s } = obs;
  const timeReordered = isFin(s.at) && isFin(prev.at) && s.at < prev.at;
  const counterDrop = (isFin(obs.beforeCold) && isFin(prev.afterCold) && (obs.beforeCold < prev.afterCold || (obs.beforeCold === 0 && prev.afterCold > 0)))
    || (isFin(obs.beforeMiss) && isFin(prev.afterMiss) && (obs.beforeMiss < prev.afterMiss || (obs.beforeMiss === 0 && prev.afterMiss > 0)))
    || (isFin(obs.startCpu) && isFin(prev.endCpu) && (obs.startCpu < prev.endCpu || (obs.startCpu === 0 && prev.endCpu > 0)));
  const identityChanged = obs.restartedFlag || s.profile !== prev.profile || Boolean(s.binarySha256 && prev.binarySha256 && s.binarySha256 !== prev.binarySha256);
  return { restarted: identityChanged || counterDrop || timeReordered, timeReordered };
}

function stepKnob(st, knob, dir, nowMs, cfg) {
  if (dir === 0) { st.streak = 0; st.streakDir = 0; return { action: 'hold', value: st.value, reason: 'no_confirmed_pressure' }; }
  st.streak = st.streakDir === dir ? st.streak + 1 : 1; st.streakDir = dir;
  if (st.streak < cfg.confirmWindows) return { action: 'hold', value: st.value, reason: 'hysteresis_confirming' };
  if (st.lastChangeAt !== null && nowMs - st.lastChangeAt < cfg.cooldownMs) return { action: 'hold', value: st.value, reason: 'cooldown_active' };
  const next = Math.min(knob.max, Math.max(knob.min, st.value + dir * knob.step));
  if (next === st.value) return { action: 'hold', value: st.value, reason: dir > 0 ? 'at_max_bound' : 'at_min_bound' };
  st.value = next; st.lastChangeAt = nowMs; st.streak = 0; st.streakDir = 0;
  return { action: dir > 0 ? 'up' : 'down', value: next, reason: dir > 0 ? 'pressure_step_up' : 'pressure_step_down' };
}

function resetKnob(st, fixed, reason) {
  const changed = st.value !== fixed;
  st.value = fixed; st.streak = 0; st.streakDir = 0; st.lastChangeAt = null;
  return { action: changed ? 'rollback' : 'hold', value: fixed, reason };
}

function summarizeKnob(decisions, key, knob) {
  let up = 0; let down = 0; let rollbacks = 0; let holds = 0;
  let minSeen = Infinity; let maxSeen = -Infinity; let finalVal = knob.fixed;
  for (const d of decisions) {
    const { action, value } = d[key];
    finalVal = value;
    if (value < minSeen) minSeen = value;
    if (value > maxSeen) maxSeen = value;
    if (action === 'up') up += 1;
    else if (action === 'down') down += 1;
    else if (action === 'rollback') rollbacks += 1;
    else holds += 1;
  }
  return {
    unit: knob.unit, fixed: knob.fixed, final: finalVal,
    minSeen: decisions.length ? minSeen : knob.fixed, maxSeen: decisions.length ? maxSeen : knob.fixed,
    changes: up + down + rollbacks, up, down, rollbacks, holds,
  };
}

/** Replay PM-0186 observations offline and return per-window decisions and aggregate summary. */
export function replayRecords(records, overrides = {}) {
  const cfg = resolveReplayConfig(overrides);
  const conc = { value: cfg.projectConcurrency.fixed, streak: 0, streakDir: 0, lastChangeAt: null };
  const cache = { value: cfg.cacheContextsPerThread.fixed, streak: 0, streakDir: 0, lastChangeAt: null };
  const clearStreaks = () => { conc.streak = 0; conc.streakDir = 0; cache.streak = 0; cache.streakDir = 0; };
  const decisions = [];
  let prev = null; let prevRepCount = null; let memPressured = false;
  let missingStreak = 0; let restartsDetected = 0; let timeReorders = 0; let metricDropouts = 0; let replicaReturns = 0; let clockMs = 0;

  for (const raw of records) {
    const obs = raw && raw.s ? raw : toObservation(raw);
    const { s } = obs;
    const badTimestamp = s.at !== undefined && s.at !== null && !isFin(s.at);
    const nowMs = isFin(s.at) ? s.at : (clockMs += Math.max(1, isFin(s.durationMs) ? s.durationMs : 1000));
    const { restarted, timeReordered } = detectReset(obs, prev);
    const replicaReturned = prevRepCount !== null && obs.replicaReadyCount !== null && obs.replicaReadyCount > prevRepCount;
    const metricsMissing = obs.metricsMissingFlag || badTimestamp || !isFin(s.rssPeakMiB) || !isFin(s.p95Ms) || !isFin(s.contextCacheMisses) || !isFin(s.cpuMs) || !isFin(s.sent);
    const errorElevated = isFin(s.errorRatePct) && s.errorRatePct >= cfg.rollbackOnErrorRatePct;
    // A complete outage has no successful latency percentile. The known
    // failure rate still requires the same rollback as a partial outage.
    const allFailed = errorElevated && isFin(s.sent) && s.sent >= cfg.minSamples && s.failed === s.sent;
    let concDec; let cacheDec;
    if (obs.operatorRollback || restarted) {
      if (restarted) restartsDetected += 1;
      if (timeReordered) timeReorders += 1;
      const reason = obs.operatorRollback ? 'operator_rollback' : (timeReordered ? 'time_reordered_reset' : 'restart_reset');
      concDec = resetKnob(conc, cfg.projectConcurrency.fixed, reason);
      cacheDec = resetKnob(cache, cfg.cacheContextsPerThread.fixed, reason);
      memPressured = false; missingStreak = 0;
    } else if (metricsMissing && !allFailed) {
      metricDropouts += 1; missingStreak += 1; clearStreaks();
      const rb = missingStreak >= cfg.maxMissingBeforeRollback;
      concDec = rb ? resetKnob(conc, cfg.projectConcurrency.fixed, 'metric_dropout_rollback') : { action: 'hold', value: conc.value, reason: 'metrics_missing' };
      cacheDec = rb ? resetKnob(cache, cfg.cacheContextsPerThread.fixed, 'metric_dropout_rollback') : { action: 'hold', value: cache.value, reason: 'metrics_missing' };
    } else if ((replicaReturned && !allFailed) || s.sent < cfg.minSamples) {
      if (replicaReturned) replicaReturns += 1;
      missingStreak = 0; clearStreaks();
      const reason = replicaReturned ? 'replica_return_stabilize' : 'insufficient_data';
      concDec = { action: 'hold', value: conc.value, reason }; cacheDec = { action: 'hold', value: cache.value, reason };
    } else if (errorElevated) {
      if (metricsMissing) metricDropouts += 1;
      if (replicaReturned) replicaReturns += 1;
      missingStreak = 0; memPressured = false;
      const diverged = conc.value !== cfg.projectConcurrency.fixed || cache.value !== cfg.cacheContextsPerThread.fixed;
      if (diverged) {
        concDec = resetKnob(conc, cfg.projectConcurrency.fixed, 'error_rate_rollback');
        cacheDec = resetKnob(cache, cfg.cacheContextsPerThread.fixed, 'error_rate_rollback');
      } else {
        clearStreaks();
        concDec = { action: 'hold', value: conc.value, reason: 'error_rate_hold' };
        cacheDec = { action: 'hold', value: cache.value, reason: 'error_rate_hold' };
      }
    } else {
      missingStreak = 0;
      const memHighNow = cfg.rssLimitMiB !== null && s.rssPeakMiB >= cfg.rssLimitMiB * cfg.enterMemRatio;
      if (memHighNow) memPressured = true;
      else if (cfg.rssLimitMiB !== null && s.rssPeakMiB <= cfg.rssLimitMiB * cfg.exitMemRatio) memPressured = false;
      const declared = cfg.systemReserve.threads;
      const recorded = obs.reportedSystemThreads;
      const splitConflict = recorded === 'invalid' || (declared !== null && recorded !== null && String(declared) !== String(recorded));
      const verifiedSplit = splitConflict ? null : (declared ?? recorded);
      const lanes = verifiedSplit === null ? null : projectLaneCount(s.workers, verifiedSplit);
      const pureProjectCpu = isFin(s.sysInvocations) && s.sysInvocations === 0;
      const hasCpuHeadroom = lanes !== null && pureProjectCpu && isFin(s.cpuUtilPct) && s.cpuUtilPct <= lanes * cfg.cpuHeadroomMaxPct;
      const cpuHigh = lanes !== null && pureProjectCpu && isFin(s.cpuUtilPct) && s.cpuUtilPct >= lanes * cfg.cpuHighPct;
      const hasMemHeadroom = cfg.rssLimitMiB !== null && !memPressured && s.rssPeakMiB <= cfg.rssLimitMiB * cfg.exitMemRatio;
      const hasQueueMetric = isFin(s.admissionQueueWaitUs) || isFin(s.v8QueueWaitUs);
      const queueUsPerReq = hasQueueMetric ? ((isFin(s.admissionQueueWaitUs) ? s.admissionQueueWaitUs : 0) + (isFin(s.v8QueueWaitUs) ? s.v8QueueWaitUs : 0)) / s.sent : 0;
      const substantialQueue = hasQueueMetric && queueUsPerReq >= cfg.minQueueUsPerReq;
      const unexplained503 = isFin(s.http503) && s.http503 > 0 && !substantialQueue;
      const growthBlocked = obs.nodeNotReady || unexplained503;
      const concDir = memHighNow || (cpuHigh && substantialQueue) ? -1 : (!growthBlocked && substantialQueue && hasCpuHeadroom && hasMemHeadroom ? 1 : 0);
      const cacheFull = lanes !== null && isFin(s.cachedContextsEnd) && s.cachedContextsEnd >= cache.value * lanes;
      const cacheDir = memHighNow ? -1 : (!growthBlocked && hasMemHeadroom && hasCpuHeadroom && cacheFull && s.contextCacheMisses / s.sent >= 0.15 ? 1 : 0);
      concDec = stepKnob(conc, cfg.projectConcurrency, concDir, nowMs, cfg);
      cacheDec = stepKnob(cache, cfg.cacheContextsPerThread, cacheDir, nowMs, cfg);
    }
    decisions.push({ profile: s.profile, phase: s.phase, restarted, timeReordered, metricsMissing, replicaReturned, nodeNotReady: obs.nodeNotReady, projectConcurrency: concDec, cacheContextsPerThread: cacheDec });
    if (!badTimestamp) prev = { profile: s.profile, binarySha256: s.binarySha256, at: s.at, afterCold: obs.afterCold, afterMiss: obs.afterMiss, endCpu: obs.endCpu };
    if (obs.replicaReadyCount !== null) prevRepCount = obs.replicaReadyCount;
  }

  const byProfile = Object.fromEntries([...new Set(decisions.map((d) => d.profile))].map((p) => {
    const g = decisions.filter((d) => d.profile === p);
    return [p, { windows: g.length, projectConcurrency: summarizeKnob(g, 'projectConcurrency', cfg.projectConcurrency), cacheContextsPerThread: summarizeKnob(g, 'cacheContextsPerThread', cfg.cacheContextsPerThread) }];
  }));
  return {
    mode: 'offline-shadow-replay', causalGainProven: false, caveat: CAUSAL_CAVEAT, config: cfg, decisions,
    checks: {
      projectConcurrencyWithinBounds: decisions.every((d) => d.projectConcurrency.value >= cfg.projectConcurrency.min && d.projectConcurrency.value <= cfg.projectConcurrency.max),
      cachePerThreadWithinBounds: decisions.every((d) => d.cacheContextsPerThread.value >= cfg.cacheContextsPerThread.min && d.cacheContextsPerThread.value <= cfg.cacheContextsPerThread.max),
      systemReserveTargeted: false, projectWeightsTargeted: false, liveEnforcementVerified: false,
    },
    aggregates: { windows: decisions.length, restartsDetected, timeReorders, metricDropouts, replicaReturns, projectConcurrency: summarizeKnob(decisions, 'projectConcurrency', cfg.projectConcurrency), cacheContextsPerThread: summarizeKnob(decisions, 'cacheContextsPerThread', cfg.cacheContextsPerThread), byProfile },
  };
}

/** Parse and validate CLI arguments strictly, rejecting missing values and malformed specs. */
export function parseCliArgs(argv) {
  const overrides = {}; const files = [];
  const knob = (flag, raw) => {
    const parts = String(raw).split(':');
    if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) throw new Error(`Invalid ${flag} spec (expected fixed:min:max:step)`);
    const [fixed, min, max, step] = parts.map(Number); return { fixed, min, max, step };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`); return argv[++i]; };
    if (a === '--concurrency') overrides.projectConcurrency = knob(a, val());
    else if (a === '--cache-per-thread') overrides.cacheContextsPerThread = knob(a, val());
    else if (a === '--rss-limit-mib') overrides.rssLimitMiB = Number(val());
    else if (a === '--cooldown-ms') overrides.cooldownMs = Number(val());
    else if (a === '--confirm-windows') overrides.confirmWindows = Number(val());
    else if (a === '--min-samples') overrides.minSamples = Number(val());
    else if (a === '--min-queue-us-per-req') overrides.minQueueUsPerReq = Number(val());
    else if (a === '--system-reserve') overrides.systemReserve = { ...(overrides.systemReserve ?? {}), inflight: Number(val()) };
    else if (a === '--system-threads') overrides.systemReserve = { ...(overrides.systemReserve ?? {}), threads: parseSystemThreadsValue(val()) };
    else if (!a.startsWith('-')) files.push(a);
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!files.length) throw new Error('Expected at least one PM-0186 NDJSON file');
  resolveReplayConfig(overrides);
  return { overrides, files };
}

/** Stream PM-0186 NDJSON files without retaining raw request samples across lines. */
export async function replayFiles(files, overrides = {}) {
  const obsList = [];
  for (const file of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) if (line.trim()) obsList.push(toObservation(JSON.parse(line)));
  }
  return replayRecords(obsList, overrides);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  Promise.resolve().then(() => parseCliArgs(process.argv.slice(2)))
    .then(({ overrides, files }) => replayFiles(files, overrides))
    .then(({ decisions: _omit, ...aggregateOnly }) => console.log(JSON.stringify(aggregateOnly, null, 2)))
    .catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
}
