#!/usr/bin/env node
/**
 * Opt-in local benchmark harness for PM-0186 (10, 1,000, and 10,000 rarely-active projects)
 * against the real native `mosetta-rt` binary with zero `sys:*` roles and zero public services.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertPhaseLoadValid,
  buildProfileComparison,
  formatCsvReport,
  formatJsonReport,
  formatMarkdownReport,
  parseLsofFdCount,
  parseProcStatCpuMs,
  parseProcStatusRssKiB,
  parsePsOutput,
  sanitizeHealthSnapshot,
  summarizePhaseRecord,
} from './rareProjectsMetrics.mjs';
import {
  buildSyntheticWorkerModules,
  buildWorkloadPlan,
  formatProjectId,
  SUPPORTED_PROFILE_COUNTS,
} from './rareProjectsWorkload.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, '..');
const BIN_NAME = process.platform === 'win32' ? 'mosetta-rt.exe' : 'mosetta-rt';
const FS_CLEANUP_RETRY = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

/** Minimal OS-only environment whitelist passed into the isolated `mosetta-rt` child process. */
export const RUNTIME_ENV_WHITELIST = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SystemRoot',
  'COMSPEC',
  'USERPROFILE',
  'PATHEXT',
]);

function isRegularFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the native `mosetta-rt` binary path without building workspace code.
 * Fails immediately when an explicit path or `MOSETTA_RT_BIN` does not exist — never falls back silently.
 */
export function resolveNativeRuntimeBinary(explicitPath, sourceEnv = process.env) {
  if (explicitPath !== undefined && explicitPath !== null) {
    const trimmed = String(explicitPath).trim();
    if (!trimmed || !isRegularFile(path.resolve(trimmed))) {
      throw new Error('Explicit mosetta-rt binary path does not exist or is not a file');
    }
    return path.resolve(trimmed);
  }

  const envBin = sourceEnv && typeof sourceEnv.MOSETTA_RT_BIN === 'string'
    ? sourceEnv.MOSETTA_RT_BIN.trim()
    : '';
  if (envBin) {
    const resolved = path.resolve(envBin);
    if (!isRegularFile(resolved)) {
      throw new Error('MOSETTA_RT_BIN does not exist or is not a file');
    }
    return resolved;
  }

  const defaults = [
    path.join(PKG_ROOT, 'native', 'target', 'release', BIN_NAME),
    path.join(PKG_ROOT, 'native', 'target', 'debug', BIN_NAME),
  ];
  const found = defaults.find(isRegularFile);
  if (!found) {
    throw new Error('Unable to locate default native mosetta-rt binary');
  }
  return path.resolve(found);
}

/** Compute exact SHA-256 hex digest and byte size of the runtime binary without exposing its path. */
export async function identifyRuntimeBinary(binaryPath) {
  const stat = fs.statSync(binaryPath);
  if (!stat.isFile()) {
    throw new Error('Runtime binary target is not a regular file');
  }
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(binaryPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return {
    sha256: hash.digest('hex'),
    sizeBytes: stat.size,
  };
}

/** Validate `systemThreads` (`auto`, `dynamic`, or integer `1 <= n < workers`). */
export function normalizeSystemThreads(raw, workers) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'auto';
  const text = String(raw).trim();
  if (text === 'auto' || text === 'dynamic') return text;
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid systemThreads: ${String(raw)} (expected auto, dynamic, or integer 1..${workers - 1})`);
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value >= workers) {
    throw new Error(`Invalid systemThreads: ${String(raw)} (expected integer 1..${workers - 1} for workers=${workers})`);
  }
  return value;
}

/**
 * Build a minimal whitelisted environment for `mosetta-rt` so ambient backups, S3 credentials,
 * proxies, cluster peers, or stray `MOSETTA_*` settings can never leak into a benchmark run.
 * @param {Record<string, unknown>} options
 * @param {string} controlToken
 * @param {NodeJS.ProcessEnv} [sourceEnv]
 * @returns {Record<string, string>}
 */
export function buildIsolatedRuntimeEnv(options, controlToken, sourceEnv = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const key of RUNTIME_ENV_WHITELIST) {
    const value = sourceEnv ? sourceEnv[key] : undefined;
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  env.MOSETTA_RT_CONTROL_TOKEN = controlToken;
  if (options?.contextMode) env.MOSETTA_RT_CONTEXT_MODE = String(options.contextMode);
  if (options?.contextPolicy) env.MOSETTA_RT_PROJECT_CONTEXT_POLICY = String(options.contextPolicy);
  if (options?.systemThreads !== undefined) env.MOSETTA_RT_SYSTEM_THREADS = String(options.systemThreads);
  return env;
}

/** Sample RSS (KiB), CPU time (ms), and open file descriptor count for a local PID. */
export function sampleProcessUsage(pid) {
  let rssKiB = null;
  let cpuMs = null;
  let descriptors = null;
  let descriptorSource = 'unavailable';

  if (process.platform === 'linux') {
    try {
      rssKiB = parseProcStatusRssKiB(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
      cpuMs = parseProcStatCpuMs(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      // fallback to ps below
    }
    try {
      descriptors = fs.readdirSync(`/proc/${pid}/fd`).length;
      descriptorSource = 'procfs';
    } catch {
      descriptors = null;
    }
  }

  if (rssKiB === null || cpuMs === null) {
    try {
      const psOut = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = parsePsOutput(psOut);
      if (rssKiB === null) rssKiB = parsed.rssKiB;
      if (cpuMs === null) cpuMs = parsed.cpuMs;
    } catch {
      // process may have exited or ps unavailable
    }
  }

  if (descriptors === null && process.platform === 'darwin') {
    try {
      const lsofOut = execFileSync('lsof', ['-p', String(pid), '-F', 'f'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      descriptors = parseLsofFdCount(lsofOut);
      if (descriptors !== null) descriptorSource = 'lsof';
    } catch {
      descriptors = null;
    }
  }

  return { at: Date.now(), rssKiB, cpuMs, descriptors, descriptorSource };
}

function seedRegistrySqlite(sqlDir, projectCount) {
  fs.mkdirSync(sqlDir, { recursive: true });
  const db = new DatabaseSync(path.join(sqlDir, 'registry.sqlite'));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        subdomain TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        ready INTEGER NOT NULL DEFAULT 1
      );
    `);
    db.exec('BEGIN IMMEDIATE');
    const insert = db.prepare(
      'INSERT INTO projects (id, subdomain, status, mode, ready) VALUES (?, ?, \'active\', \'shared\', 1)',
    );
    for (let i = 0; i < projectCount; i += 1) {
      const id = formatProjectId(i);
      insert.run(id, id);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function writeStartupBundles(bundlesDir, projectCount, moduleMode, sqlMode) {
  fs.mkdirSync(bundlesDir, { recursive: true });
  const v1 = buildSyntheticWorkerModules(1, sqlMode);
  fs.writeFileSync(path.join(bundlesDir, 'worker.mjs'), v1.modules['index.mjs'], 'utf8');
  fs.writeFileSync(path.join(bundlesDir, 'version-v1.mjs'), v1.modules['version.mjs'], 'utf8');

  const bindings = sqlMode === 'off' ? [] : ['DATABASE'];
  const workers = moduleMode === 'wildcard'
    ? [{
        tenantKey: 'prj:*:main',
        entry: 'index.mjs',
        modules: { 'index.mjs': 'worker.mjs', 'version.mjs': 'version-v1.mjs' },
        bindings,
      }]
    : Array.from({ length: projectCount }, (_, idx) => {
        const id = formatProjectId(idx);
        return {
          tenantKey: `prj:${id}:main`,
          entry: 'index.mjs',
          modules: { 'index.mjs': 'worker.mjs', 'version.mjs': 'version-v1.mjs' },
          bindings,
          dbNamespace: `app_${id}`,
        };
      });

  fs.writeFileSync(path.join(bundlesDir, 'bundles-manifest.json'), JSON.stringify({ workers }), 'utf8');
}

function tryParseReadyLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed
      && parsed.event === 'ready'
      && typeof parsed.httpAddr === 'string'
      && typeof parsed.internalAddr === 'string'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function parsePort(addr) {
  const idx = addr.lastIndexOf(':');
  const port = idx >= 0 ? Number(addr.slice(idx + 1)) : NaN;
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid announced address: ${addr}`);
  }
  return port;
}

function waitForReady(child, timeoutMs, stderrLines) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for mosetta-rt ready announcement`));
    }, timeoutMs);

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners('data');
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
      if (err) reject(err);
      else resolve(value);
    }

    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const ready = tryParseReadyLine(line);
        if (ready) {
          finish(null, ready);
          return;
        }
      }
    });
    child.once('error', (err) => finish(err));
    child.once('exit', (code, signal) => {
      const tail = stderrLines.slice(-10).join('\n');
      finish(new Error(`mosetta-rt exited before ready (code=${String(code)}, signal=${String(signal)})${tail ? `\n${tail}` : ''}`));
    });
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once('exit', onExit);
  });
}

function cleanupWorkDir(workDir) {
  try {
    fs.rmSync(workDir, FS_CLEANUP_RETRY);
  } catch {
    // best-effort cleanup of ephemeral benchmark directory
  }
}

function httpLoopbackRequest(params) {
  const { port, method, reqPath, headers, body, agent, timeoutMs = 15000 } = params;
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let ttfbMs = null;
    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers, agent },
      (res) => {
        ttfbMs = performance.now() - started;
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
            ttfbMs,
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('HTTP request timeout')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function fetchInternalHealth(internalPort) {
  const res = await httpLoopbackRequest({
    port: internalPort,
    method: 'GET',
    reqPath: '/__mosetta_vps_health__',
    headers: { accept: 'application/json' },
    timeoutMs: 10000,
  });
  if (res.status !== 200) {
    throw new Error(`Internal health check returned HTTP ${res.status}`);
  }
  return sanitizeHealthSnapshot(JSON.parse(res.text));
}

async function postControlJson(internalPort, controlToken, subpath, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const res = await httpLoopbackRequest({
    port: internalPort,
    method: 'POST',
    reqPath: `/__mosetta_rt_control__${subpath}`,
    headers: {
      authorization: `Bearer ${controlToken}`,
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
    },
    body,
    timeoutMs: 30000,
  });
  if (res.status !== 200) {
    throw new Error(`Control ${subpath} failed with HTTP ${res.status}`);
  }
  return JSON.parse(res.text);
}

async function startIsolatedRuntime(params) {
  const { binaryPath, config, workers, syncMode, contextMode, contextPolicy, systemThreads, tempRoot } = params;
  const baseTemp = tempRoot ? path.resolve(tempRoot) : os.tmpdir();
  fs.mkdirSync(baseTemp, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(baseTemp, 'mosetta-pm0186-'));
  let child = null;

  try {
    const dataDir = path.join(workDir, 'data');
    const sqlDir = path.join(dataDir, 'sql');
    const bundlesDir = path.join(workDir, 'bundles');
    const controlToken = crypto.randomBytes(24).toString('hex');

    const seedStarted = performance.now();
    seedRegistrySqlite(sqlDir, config.projectCount);
    writeStartupBundles(bundlesDir, config.projectCount, config.moduleMode, config.sqlMode);
    const seedMs = Number((performance.now() - seedStarted).toFixed(3));

    const args = [
      'serve',
      '--public', '127.0.0.1:0',
      '--internal', '127.0.0.1:0',
      '--data-dir', dataDir,
      '--sql-dir', sqlDir,
      '--bundles-dir', bundlesDir,
      '--platform-domain', 'mosetta.local',
      '--projects-domain', config.projectsDomain,
      '--workers', String(workers),
      '--sync-mode', syncMode,
      '--announce-json',
      '--disable-rate-limit',
      '--disable-edge-cache',
    ];

    const spawnStarted = performance.now();
    child = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildIsolatedRuntimeEnv({ contextMode, contextPolicy, systemThreads }, controlToken),
    });

    const stderrLines = [];
    child.stderr?.on('data', (chunk) => {
      for (const raw of chunk.toString('utf8').split('\n')) {
        const trimmed = raw.replace(/\r$/, '');
        if (!trimmed) continue;
        stderrLines.push(trimmed);
        if (stderrLines.length > 40) stderrLines.shift();
      }
    });

    const startupTimeoutMs = Math.max(30000, config.projectCount * 15);
    const ready = await waitForReady(child, startupTimeoutMs, stderrLines);
    const bootMs = Number((performance.now() - spawnStarted).toFixed(3));
    const publicPort = parsePort(ready.httpAddr);
    const internalPort = parsePort(ready.internalAddr);
    const pid = Number(ready.pid || child.pid || 0);
    const spawnedChild = child;

    return {
      pid,
      publicPort,
      internalPort,
      controlToken,
      seedMs,
      bootMs,
      engine: String(ready.engine ?? 'unknown'),
      async close() {
        try {
          if (spawnedChild.exitCode === null && spawnedChild.signalCode === null) {
            await postControlJson(internalPort, controlToken, '/shutdown', {}).catch(() => null);
            const exited = await waitForExit(spawnedChild, 5000);
            if (!exited) {
              spawnedChild.kill('SIGTERM');
              const afterTerm = await waitForExit(spawnedChild, 1500);
              if (!afterTerm) {
                spawnedChild.kill('SIGKILL');
                await waitForExit(spawnedChild, 1500);
              }
            }
          }
        } finally {
          cleanupWorkDir(workDir);
        }
      },
    };
  } catch (err) {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
      await waitForExit(child, 1000);
    }
    cleanupWorkDir(workDir);
    throw err;
  }
}

function verifyProjectResponse(reqSpec, res, stateBeforeSend, currentState, sqlMode) {
  if (res.status !== 200) {
    return { ok: false, coldFlag: 0, version: 0, errorCode: `http_${res.status}` };
  }
  const actualProject = String(res.headers['x-pm0186-project'] ?? '').toLowerCase();
  const actualVersion = Number(res.headers['x-pm0186-version'] ?? 0);
  const coldFlag = res.headers['x-pm0186-cold'] === '1' ? 1 : 0;

  if (actualProject !== reqSpec.projectId) {
    return { ok: false, coldFlag, version: actualVersion, errorCode: 'mismatch' };
  }
  if (stateBeforeSend === 'v2' && actualVersion !== 2) {
    return { ok: false, coldFlag, version: actualVersion, errorCode: 'stale_version' };
  }
  if (stateBeforeSend === 'v1' && currentState === 'v1' && actualVersion !== 1) {
    return { ok: false, coldFlag, version: actualVersion, errorCode: 'stale_version' };
  }
  if (actualVersion !== 1 && actualVersion !== 2) {
    return { ok: false, coldFlag, version: actualVersion, errorCode: 'mismatch' };
  }

  if (reqSpec.route === 'data') {
    try {
      const parsed = JSON.parse(res.text);
      if (parsed.projectId !== reqSpec.projectId || Number(parsed.version) !== actualVersion) {
        return { ok: false, coldFlag, version: actualVersion, errorCode: 'mismatch' };
      }
      if (sqlMode !== 'off' && (typeof parsed.dbProbe !== 'number' || parsed.dbProbe < 1)) {
        return { ok: false, coldFlag, version: actualVersion, errorCode: 'mismatch' };
      }
    } catch {
      return { ok: false, coldFlag, version: actualVersion, errorCode: 'mismatch' };
    }
  } else if (!res.text.includes(`<title>${reqSpec.projectId}:v${actualVersion}</title>`)) {
    return { ok: false, coldFlag, version: actualVersion, errorCode: 'mismatch' };
  }

  return { ok: true, coldFlag, version: actualVersion, errorCode: '' };
}

async function runRolloutWave(params) {
  const { runtime, rolloutTargets, projectStates, sqlMode } = params;
  const v2 = buildSyntheticWorkerModules(2, sqlMode);
  const bindings = sqlMode === 'off' ? [] : ['DATABASE'];
  const started = performance.now();
  let succeeded = 0;
  let failed = 0;

  for (const projectIndex of rolloutTargets) {
    const projectId = formatProjectId(projectIndex);
    projectStates.set(projectId, 'deploying');
    try {
      const result = await postControlJson(runtime.internalPort, runtime.controlToken, '/modules/deploy', {
        tenantKey: `prj:${projectId}:main`,
        entry: v2.entry,
        modules: v2.modules,
        bindings,
        version: 2,
        dbNamespace: `app_${projectId}`,
      });
      if (result && result.ok && Number(result.version) === 2) {
        projectStates.set(projectId, 'v2');
        succeeded += 1;
      } else {
        projectStates.set(projectId, 'v1');
        failed += 1;
      }
    } catch {
      projectStates.set(projectId, 'v1');
      failed += 1;
    }
  }

  return {
    targets: rolloutTargets.length,
    succeeded,
    failed,
    durationMs: Number((performance.now() - started).toFixed(3)),
  };
}

async function executePhase(params) {
  const {
    runtime,
    binaryMeta,
    phase,
    config,
    workers,
    systemThreads,
    contextMode,
    maxInFlight,
    projectStates,
  } = params;

  const usageStart = sampleProcessUsage(runtime.pid);
  const healthBefore = await fetchInternalHealth(runtime.internalPort);
  const usageSamples = [];
  const createAgent = () => new http.Agent({
    keepAlive: true,
    maxSockets: Math.max(16, maxInFlight + 16),
    maxFreeSockets: 64,
  });

  let agent = createAgent();
  if (phase.pauseBeforeMs > 0) {
    agent.destroy();
    await delay(phase.pauseBeforeMs);
    usageSamples.push(sampleProcessUsage(runtime.pid));
    agent = createAgent();
  }

  const samples = [];
  const pending = new Set();
  let clientMaxInflight = 0;
  let maxScheduleLagMs = 0;
  let rolloutPromise = null;

  const sampleIntervalMs = phase.durationMs >= 600
    ? Math.max(250, Math.min(1000, Math.floor(phase.durationMs / 3)))
    : 0;
  const sampler = sampleIntervalMs > 0
    ? setInterval(() => {
        usageSamples.push(sampleProcessUsage(runtime.pid));
      }, sampleIntervalMs)
    : null;

  const epoch = performance.now();

  function dispatchRequest(reqSpec, scheduledAt) {
    const sentAt = performance.now();
    const plannedUs = Math.round(reqSpec.offsetMs * 1000);
    const delayUs = Math.round((sentAt - scheduledAt) * 1000);
    const lagMs = Math.max(0, sentAt - scheduledAt);
    if (lagMs > maxScheduleLagMs) maxScheduleLagMs = lagMs;

    if (pending.size >= maxInFlight) {
      const totalUs = Math.round(lagMs * 1000);
      samples.push([reqSpec.route, reqSpec.projectIndex, 0, 0, 0, 0, totalUs, totalUs, 'client_drop', plannedUs, delayUs]);
      return;
    }

    const stateBeforeSend = projectStates.get(reqSpec.projectId) ?? 'v1';
    const job = httpLoopbackRequest({
      port: runtime.publicPort,
      method: 'GET',
      reqPath: reqSpec.path,
      headers: { host: reqSpec.host },
      agent,
      timeoutMs: 15000,
    })
      .then((res) => {
        const currentState = projectStates.get(reqSpec.projectId) ?? 'v1';
        const verified = verifyProjectResponse(reqSpec, res, stateBeforeSend, currentState, config.sqlMode);
        const totalUs = Math.round((performance.now() - sentAt + lagMs) * 1000);
        const ttfbUs = Math.round((res.ttfbMs + lagMs) * 1000);
        samples.push([
          reqSpec.route,
          reqSpec.projectIndex,
          res.status,
          verified.ok ? 1 : 0,
          verified.coldFlag,
          verified.version,
          totalUs,
          ttfbUs,
          verified.errorCode,
          plannedUs,
          delayUs,
        ]);
      })
      .catch(() => {
        const totalUs = Math.round((performance.now() - sentAt + lagMs) * 1000);
        samples.push([reqSpec.route, reqSpec.projectIndex, 0, 0, 0, 0, totalUs, totalUs, 'transport', plannedUs, delayUs]);
      })
      .finally(() => {
        pending.delete(job);
      });

    pending.add(job);
    if (pending.size > clientMaxInflight) clientMaxInflight = pending.size;
  }

  try {
    let rolloutTriggered = false;
    for (const reqSpec of phase.requests) {
      const due = epoch + reqSpec.offsetMs;
      const waitMs = due - performance.now();
      if (waitMs > 0) await delay(waitMs);
      if (
        !rolloutTriggered
        && phase.rolloutTriggerOffsetMs !== null
        && performance.now() - epoch >= phase.rolloutTriggerOffsetMs
      ) {
        rolloutTriggered = true;
        rolloutPromise = runRolloutWave({
          runtime,
          rolloutTargets: phase.rolloutTargets,
          projectStates,
          sqlMode: config.sqlMode,
        });
      }
      dispatchRequest(reqSpec, due);
    }

    if (!rolloutTriggered && phase.rolloutTriggerOffsetMs !== null) {
      rolloutTriggered = true;
      rolloutPromise = runRolloutWave({
        runtime,
        rolloutTargets: phase.rolloutTargets,
        projectStates,
        sqlMode: config.sqlMode,
      });
    }

    await Promise.all(pending);
    const rollout = rolloutPromise ? await rolloutPromise : null;
    const durationMs = Math.max(phase.durationMs, performance.now() - epoch);

    agent.destroy();
    await delay(20);
    const usageEnd = sampleProcessUsage(runtime.pid);
    const healthAfter = await fetchInternalHealth(runtime.internalPort);

    return {
      at: Date.now(),
      binary: {
        sha256: binaryMeta.sha256,
        sizeBytes: binaryMeta.sizeBytes,
        version: healthAfter.version ?? healthBefore.version ?? null,
        engine: runtime.engine,
      },
      profile: config.profile,
      projectCount: config.projectCount,
      seed: config.seed,
      trial: config.trial,
      phase: phase.name,
      moduleMode: config.moduleMode,
      sqlMode: config.sqlMode,
      workers,
      systemThreads,
      contextMode,
      targetRps: phase.targetRps,
      scheduledDurationMs: phase.durationMs,
      durationMs: Number(durationMs.toFixed(3)),
      maxScheduleLagMs: Number(maxScheduleLagMs.toFixed(3)),
      sloMs: config.sloMs,
      clientMaxInflight,
      setup: { seedMs: runtime.seedMs, bootMs: runtime.bootMs },
      rollout,
      usageStart,
      usageSamples,
      usageEnd,
      healthBefore,
      healthAfter,
      samples,
    };
  } finally {
    if (sampler) clearInterval(sampler);
    agent.destroy();
  }
}

/**
 * Run a full 5-phase PM-0186 benchmark for a single registered project count (`10`, `1000`, `10000`, ...)
 * against a fresh, isolated local `mosetta-rt` process with dynamic ports.
 */
export async function runRareProjectsBenchmark(options = {}) {
  const binaryPath = resolveNativeRuntimeBinary(options.binaryPath);
  const binaryMeta = await identifyRuntimeBinary(binaryPath);
  const plan = buildWorkloadPlan(options);
  const workers = Number(options.workers ?? 4);
  const syncMode = String(options.syncMode ?? 'normal');
  const maxInFlight = Number(options.maxInFlight ?? 128);
  const contextMode = String(options.contextMode ?? 'warm');

  if (!Number.isInteger(workers) || workers < 1 || workers > 32) {
    throw new Error(`Invalid workers: ${String(options.workers)}`);
  }
  const systemThreads = normalizeSystemThreads(options.systemThreads, workers);
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 4096) {
    throw new Error(`Invalid maxInFlight: ${String(options.maxInFlight)}`);
  }

  if (options.outPath) {
    fs.mkdirSync(path.dirname(path.resolve(options.outPath)), { recursive: true });
  }

  const runtime = await startIsolatedRuntime({
    binaryPath,
    config: plan.config,
    workers,
    syncMode,
    contextMode: options.contextMode,
    contextPolicy: options.contextPolicy,
    systemThreads: options.systemThreads === undefined ? undefined : systemThreads,
    tempRoot: options.tempRoot,
  });

  const projectStates = new Map();
  const records = [];
  const summaries = [];

  try {
    for (const phase of plan.phases) {
      const record = await executePhase({
        runtime,
        binaryMeta,
        phase,
        config: plan.config,
        workers,
        systemThreads,
        contextMode,
        maxInFlight,
        projectStates,
      });
      if (options.outPath) {
        fs.appendFileSync(options.outPath, `${JSON.stringify(record)}\n`, 'utf8');
      }
      const summary = summarizePhaseRecord(record);
      records.push(record);
      summaries.push(summary);
      assertPhaseLoadValid(summary, {
        requireZeroFailures: Boolean(options.requireZeroFailures),
      });
    }
  } finally {
    await runtime.close();
  }

  return {
    binary: {
      sha256: binaryMeta.sha256,
      sizeBytes: binaryMeta.sizeBytes,
      version: records[0]?.binary?.version ?? null,
      engine: runtime.engine,
    },
    config: plan.config,
    setup: { seedMs: runtime.seedMs, bootMs: runtime.bootMs, engine: runtime.engine },
    records,
    summaries,
  };
}

function parseCliArgs(argv) {
  const opts = {
    profiles: null,
    projects: null,
    outPath: null,
    reportMd: null,
    reportCsv: null,
    reportJson: null,
    binaryPath: null,
    seed: 20261228,
    trial: 0,
    baseRps: 60,
    phaseDurationMs: 2000,
    peakMultiplier: 2.5,
    cooldownMultiplier: 0.4,
    cooldownPauseMs: 200,
    sqlMode: 'read',
    sqlRatio: 0.25,
    moduleMode: 'per-project',
    rolloutCount: 10,
    workers: 4,
    maxInFlight: 128,
    syncMode: 'normal',
    contextMode: undefined,
    contextPolicy: undefined,
    systemThreads: undefined,
    requireZeroFailures: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--strict') opts.requireZeroFailures = true;
    else if (arg === '--profiles') opts.profiles = next().split(',').map((s) => Number(s.trim()));
    else if (arg === '--projects') opts.projects = Number(next());
    else if (arg === '--out') opts.outPath = next();
    else if (arg === '--report-md') opts.reportMd = next();
    else if (arg === '--report-csv') opts.reportCsv = next();
    else if (arg === '--report-json') opts.reportJson = next();
    else if (arg === '--bin') opts.binaryPath = next();
    else if (arg === '--seed') opts.seed = Number(next());
    else if (arg === '--trial') opts.trial = Number(next());
    else if (arg === '--rps') opts.baseRps = Number(next());
    else if (arg === '--phase-ms') opts.phaseDurationMs = Number(next());
    else if (arg === '--peak-mult') opts.peakMultiplier = Number(next());
    else if (arg === '--cooldown-mult') opts.cooldownMultiplier = Number(next());
    else if (arg === '--cooldown-pause-ms') opts.cooldownPauseMs = Number(next());
    else if (arg === '--sql-mode') opts.sqlMode = next();
    else if (arg === '--sql-ratio') opts.sqlRatio = Number(next());
    else if (arg === '--module-mode') opts.moduleMode = next();
    else if (arg === '--rollout-count') opts.rolloutCount = Number(next());
    else if (arg === '--workers') opts.workers = Number(next());
    else if (arg === '--max-inflight') opts.maxInFlight = Number(next());
    else if (arg === '--sync-mode') opts.syncMode = next();
    else if (arg === '--context-mode') opts.contextMode = next();
    else if (arg === '--context-policy') opts.contextPolicy = next();
    else if (arg === '--system-threads') opts.systemThreads = next();
    else throw new Error(`Unknown CLI argument: ${arg}`);
  }
  return opts;
}

function printUsage() {
  console.log([
    'PM-0186 opt-in local rare-project benchmark runner (native mosetta-rt, zero sys roles)',
    '',
    'Usage:',
    '  node packages/runtime-host/scripts/runRareProjectsBench.mjs --out <file.ndjson> [options]',
    '',
    'Options:',
    `  --profiles <list>          Comma-separated project counts (e.g. ${SUPPORTED_PROFILE_COUNTS.join(',')})`,
    '  --projects <N>             Single project count (default: 10 if --profiles omitted)',
    '  --out <path>               Output NDJSON file path (required)',
    '  --report-md <path>         Optional Markdown report output path',
    '  --report-csv <path>        Optional CSV report output path',
    '  --report-json <path>       Optional JSON report output path',
    '  --bin <path>               Explicit mosetta-rt binary path (fails if missing)',
    '  --strict                   Fail immediately if any request in any phase fails',
    '  --seed <int>               Deterministic RNG seed (default: 20261228)',
    '  --trial <int>              Trial index offset (default: 0)',
    '  --rps <num>                Comparable baseline RPS per phase (default: 60)',
    '  --phase-ms <num>           Duration per phase in ms (default: 2000)',
    '  --peak-mult <num>          Burst peak RPS multiplier (default: 2.5)',
    '  --cooldown-mult <num>      Cooldown RPS multiplier (default: 0.4)',
    '  --cooldown-pause-ms <num>  Pre-cooldown idle settle pause in ms (default: 200)',
    '  --sql-mode <mode>          read | read-write | off (default: read)',
    '  --sql-ratio <0..1>         Fraction of requests hitting /data SQL route (default: 0.25)',
    '  --module-mode <mode>       per-project | wildcard (default: per-project)',
    '  --rollout-count <int>      Number of projects upgraded v1->v2 in rollout phase (default: 10)',
    '  --workers <int>            mosetta-rt V8 worker threads (default: 4)',
    '  --max-inflight <int>       Open-loop client backpressure cap (default: 128)',
    '  --sync-mode <mode>         normal | full | fullfsync (default: normal)',
    '  --context-mode <mode>      Optional MOSETTA_RT_CONTEXT_MODE override',
    '  --context-policy <policy>  Optional MOSETTA_RT_PROJECT_CONTEXT_POLICY override',
    '  --system-threads <mode>    auto | dynamic | integer 1..workers-1 (default: auto)',
  ].join('\n'));
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  if (!opts.outPath) {
    throw new Error('--out <path.ndjson> is required for CLI execution');
  }

  const profileCounts = opts.profiles && opts.profiles.length > 0
    ? opts.profiles
    : [opts.projects ?? 10];

  const allSummaries = [];
  for (const projectCount of profileCounts) {
    console.error(`[pm0186] starting profile=${projectCount} rps=${opts.baseRps} phaseMs=${opts.phaseDurationMs} seed=${opts.seed} moduleMode=${opts.moduleMode}`);
    const result = await runRareProjectsBenchmark({
      ...opts,
      profile: String(projectCount),
      projectCount,
    });
    console.error(
      `[pm0186] finished profile=${projectCount} sha256=${result.binary.sha256.slice(0, 12)} seedMs=${result.setup.seedMs} bootMs=${result.setup.bootMs} phases=${result.summaries.length}`,
    );
    allSummaries.push(...result.summaries);
  }

  const comparison = buildProfileComparison(allSummaries);
  if (opts.reportCsv) fs.writeFileSync(opts.reportCsv, formatCsvReport(allSummaries), 'utf8');
  if (opts.reportMd) fs.writeFileSync(opts.reportMd, formatMarkdownReport(allSummaries, comparison), 'utf8');
  if (opts.reportJson) fs.writeFileSync(opts.reportJson, formatJsonReport(allSummaries, comparison), 'utf8');

  console.log(formatMarkdownReport(allSummaries, comparison));
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
