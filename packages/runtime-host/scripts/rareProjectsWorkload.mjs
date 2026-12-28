/**
 * Deterministic workload planner and synthetic worker generator for PM-0186
 * (10 / 1,000 / 10,000 rarely-active projects on native mosetta-rt without sys roles).
 */

export const SUPPORTED_PROFILE_COUNTS = Object.freeze([10, 1000, 10000]);

export const STANDARD_PHASES = Object.freeze([
  'hot-top10',
  'uniform-rotation',
  'version-rollout',
  'burst-peak',
  'cooldown-recovery',
]);

export const DEFAULT_SLO_MS = Object.freeze({
  render: 150,
  data: 100,
  cold: 300,
});

export const DEFAULT_WORKLOAD_CONFIG = Object.freeze({
  projectCount: 10,
  hotCount: 10,
  seed: 20261228,
  trial: 0,
  baseRps: 60,
  phaseDurationMs: 2000,
  peakMultiplier: 2.5,
  cooldownMultiplier: 0.4,
  cooldownPauseMs: 200,
  sqlRatio: 0.25,
  sqlMode: 'read',
  rolloutCount: 10,
  rolloutTriggerFraction: 0.25,
  projectsDomain: 'sites.mosetta.local',
  moduleMode: 'per-project',
  sloMs: DEFAULT_SLO_MS,
});

/**
 * Comparable-traffic presets for 10, 1,000, and 10,000 registered projects.
 * All presets share identical aggregate request rates and phase durations.
 */
export const RARE_PROJECT_PROFILES = Object.freeze({
  '10': Object.freeze({ ...DEFAULT_WORKLOAD_CONFIG, profile: '10', projectCount: 10 }),
  '1000': Object.freeze({ ...DEFAULT_WORKLOAD_CONFIG, profile: '1000', projectCount: 1000 }),
  '10000': Object.freeze({ ...DEFAULT_WORKLOAD_CONFIG, profile: '10000', projectCount: 10000 }),
});

function assertInt(name, raw, min, max) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: ${String(raw)}`);
  }
  return value;
}

function assertNum(name, raw, min, max, exclusiveMin = false) {
  const value = Number(raw);
  const belowMin = exclusiveMin ? value <= min : value < min;
  if (!Number.isFinite(value) || belowMin || value > max) {
    throw new Error(`Invalid ${name}: ${String(raw)}`);
  }
  return value;
}

/** Mulberry32 deterministic 32-bit PRNG returning values in [0, 1). */
export function createSeededRng(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Format a zero-padded deterministic project identifier (e.g. `p00042`). */
export function formatProjectId(index) {
  return `p${String(index).padStart(5, '0')}`;
}

/** Build the deterministic host name for a synthetic project. */
export function formatProjectHost(index, projectsDomain = DEFAULT_WORKLOAD_CONFIG.projectsDomain) {
  return `${formatProjectId(index)}.${projectsDomain}`;
}

/** Validate and normalize workload configuration, rejecting invalid bounds early. */
export function resolveWorkloadConfig(overrides = {}) {
  const merged = {
    ...DEFAULT_WORKLOAD_CONFIG,
    ...overrides,
    sloMs: { ...DEFAULT_SLO_MS, ...(overrides.sloMs ?? {}) },
  };
  const projectCount = assertInt('projectCount', merged.projectCount, 1, 100000);
  const rawHotCount = assertInt('hotCount', merged.hotCount, 1, 100000);
  const hotCount = Math.min(projectCount, rawHotCount);
  const seed = assertInt('seed', merged.seed, -2147483648, 4294967295);
  const trial = assertInt('trial', merged.trial, 0, 1000000);
  const baseRps = assertNum('baseRps', merged.baseRps, 0, 20000, true);
  const phaseDurationMs = assertNum('phaseDurationMs', merged.phaseDurationMs, 50, 3600000);
  const peakMultiplier = assertNum('peakMultiplier', merged.peakMultiplier, 1, 50);
  const cooldownMultiplier = assertNum('cooldownMultiplier', merged.cooldownMultiplier, 0, 2, true);
  const cooldownPauseMs = assertNum('cooldownPauseMs', merged.cooldownPauseMs, 0, 600000);
  const sqlRatio = assertNum('sqlRatio', merged.sqlRatio, 0, 1);
  const rolloutTriggerFraction = assertNum('rolloutTriggerFraction', merged.rolloutTriggerFraction, 0, 0.8);
  const rawRolloutCount = assertInt('rolloutCount', merged.rolloutCount, 1, 100000);
  const rolloutCount = Math.min(projectCount, rawRolloutCount);

  const sqlMode = String(merged.sqlMode);
  if (sqlMode !== 'read' && sqlMode !== 'read-write' && sqlMode !== 'off') {
    throw new Error(`Invalid sqlMode: ${sqlMode}`);
  }
  const moduleMode = String(merged.moduleMode);
  if (moduleMode !== 'per-project' && moduleMode !== 'wildcard') {
    throw new Error(`Invalid moduleMode: ${moduleMode}`);
  }

  return {
    profile: String(overrides.profile ?? projectCount),
    projectCount,
    hotCount,
    seed,
    trial,
    baseRps,
    phaseDurationMs,
    peakMultiplier,
    cooldownMultiplier,
    cooldownPauseMs,
    sqlRatio: sqlMode === 'off' ? 0 : sqlRatio,
    sqlMode,
    rolloutCount,
    rolloutTriggerFraction,
    projectsDomain: String(merged.projectsDomain),
    moduleMode,
    sloMs: {
      render: assertNum('sloMs.render', merged.sloMs.render, 1, 60000),
      data: assertNum('sloMs.data', merged.sloMs.data, 1, 60000),
      cold: assertNum('sloMs.cold', merged.sloMs.cold, 1, 60000),
    },
  };
}

/** Deterministic Fisher-Yates permutation of integers `[start, end)`. */
export function buildDeterministicPermutation(start, end, rng) {
  const length = Math.max(0, end - start);
  const items = new Array(length);
  for (let i = 0; i < length; i += 1) {
    items[i] = start + i;
  }
  for (let i = length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
  return items;
}

/** Select deterministic rollout targets combining hot projects and rare tail projects. */
export function selectRolloutTargets(projectCount, hotCount, rolloutCount, rng) {
  const capped = Math.min(projectCount, Math.max(1, rolloutCount));
  if (projectCount <= hotCount || capped >= projectCount) {
    return Array.from({ length: capped }, (_, idx) => idx);
  }
  const hotTargetCount = Math.min(hotCount, Math.ceil(capped / 2));
  const rareTargetCount = Math.min(projectCount - hotCount, capped - hotTargetCount);
  const targets = Array.from({ length: hotTargetCount }, (_, idx) => idx);

  if (rareTargetCount > 0) {
    const step = (projectCount - hotCount) / rareTargetCount;
    const picked = new Set(targets);
    for (let i = 0; i < rareTargetCount; i += 1) {
      const bucketStart = hotCount + Math.floor(i * step);
      const bucketEnd = Math.min(projectCount, hotCount + Math.floor((i + 1) * step));
      const span = Math.max(1, bucketEnd - bucketStart);
      let candidate = bucketStart + Math.floor(rng() * span);
      while (picked.has(candidate) && candidate < projectCount - 1) {
        candidate += 1;
      }
      if (!picked.has(candidate)) {
        picked.add(candidate);
        targets.push(candidate);
      }
    }
  }
  return targets.sort((a, b) => a - b);
}

function chooseRoute(seq, sqlRatio) {
  if (sqlRatio <= 0) return 'render';
  if (sqlRatio >= 1) return 'data';
  return Math.floor((seq + 1) * sqlRatio) > Math.floor(seq * sqlRatio) ? 'data' : 'render';
}

function buildPhaseRequests(params) {
  const {
    phaseName,
    targetRps,
    durationMs,
    config,
    rng,
    rolloutTargets,
    rotationOrder,
    rareOrder,
  } = params;
  const totalRequests = Math.max(1, Math.round((targetRps * durationMs) / 1000));
  const intervalMs = durationMs / totalRequests;
  const rolloutSet = new Set(rolloutTargets);
  const requests = new Array(totalRequests);

  let rotCursor = Math.floor(rng() * Math.max(1, rotationOrder.length));
  let rareCursor = Math.floor(rng() * Math.max(1, rareOrder.length));

  for (let seq = 0; seq < totalRequests; seq += 1) {
    const offsetMs = Number((seq * intervalMs).toFixed(3));
    const route = chooseRoute(seq, config.sqlRatio);
    let projectIndex = 0;

    if (phaseName === 'hot-top10') {
      projectIndex = seq % config.hotCount;
    } else if (phaseName === 'uniform-rotation') {
      projectIndex = rotationOrder[rotCursor % rotationOrder.length];
      rotCursor += 1;
    } else if (phaseName === 'version-rollout') {
      if (seq % 2 === 0) {
        projectIndex = rolloutTargets[(seq / 2) % rolloutTargets.length];
      } else if (seq % 4 === 1) {
        projectIndex = Math.floor(seq / 4) % config.hotCount;
      } else {
        projectIndex = rotationOrder[rotCursor % rotationOrder.length];
        rotCursor += 1;
      }
    } else if (phaseName === 'burst-peak') {
      if (seq % 2 === 0 || rareOrder.length === 0) {
        projectIndex = Math.floor(seq / 2) % config.hotCount;
      } else {
        projectIndex = rareOrder[rareCursor % rareOrder.length];
        rareCursor += 1;
      }
    } else if (seq % 3 === 0 && rareOrder.length > 0) {
      projectIndex = rareOrder[rareCursor % rareOrder.length];
      rareCursor += 1;
    } else {
      projectIndex = seq % config.hotCount;
    }

    const projectId = formatProjectId(projectIndex);
    requests[seq] = {
      seq,
      offsetMs,
      projectIndex,
      projectId,
      host: formatProjectHost(projectIndex, config.projectsDomain),
      route,
      path: route === 'data' ? `/data?seq=${seq}` : `/?seq=${seq}`,
      isRolloutTarget: rolloutSet.has(projectIndex),
    };
  }

  return requests;
}

/**
 * Build the complete deterministic 5-phase workload plan for a given profile configuration.
 * Given identical `config` (including `seed` and `trial`), output is byte-for-byte reproducible.
 */
export function buildWorkloadPlan(overrides = {}) {
  const config = resolveWorkloadConfig(overrides);
  const effectiveSeed = (config.seed + config.trial * 1000003) >>> 0;
  const rng = createSeededRng(effectiveSeed);

  const rolloutTargets = selectRolloutTargets(
    config.projectCount,
    config.hotCount,
    config.rolloutCount,
    rng,
  );
  const rotationOrder = buildDeterministicPermutation(0, config.projectCount, rng);
  const rareOrder = config.projectCount > config.hotCount
    ? buildDeterministicPermutation(config.hotCount, config.projectCount, rng)
    : [];

  const phaseSpecs = [
    { name: 'hot-top10', targetRps: config.baseRps, pauseBeforeMs: 0, rolloutTriggerOffsetMs: null },
    { name: 'uniform-rotation', targetRps: config.baseRps, pauseBeforeMs: 0, rolloutTriggerOffsetMs: null },
    {
      name: 'version-rollout',
      targetRps: config.baseRps,
      pauseBeforeMs: 0,
      rolloutTriggerOffsetMs: Math.round(config.phaseDurationMs * config.rolloutTriggerFraction),
    },
    {
      name: 'burst-peak',
      targetRps: Number((config.baseRps * config.peakMultiplier).toFixed(3)),
      pauseBeforeMs: 0,
      rolloutTriggerOffsetMs: null,
    },
    {
      name: 'cooldown-recovery',
      targetRps: Number((config.baseRps * config.cooldownMultiplier).toFixed(3)),
      pauseBeforeMs: config.cooldownPauseMs,
      rolloutTriggerOffsetMs: null,
    },
  ];

  const phases = phaseSpecs.map((spec) => {
    const requests = buildPhaseRequests({
      phaseName: spec.name,
      targetRps: spec.targetRps,
      durationMs: config.phaseDurationMs,
      config,
      rng,
      rolloutTargets,
      rotationOrder,
      rareOrder,
    });
    return {
      name: spec.name,
      targetRps: spec.targetRps,
      durationMs: config.phaseDurationMs,
      pauseBeforeMs: spec.pauseBeforeMs,
      rolloutTriggerOffsetMs: spec.rolloutTriggerOffsetMs,
      rolloutTargets: spec.name === 'version-rollout' ? rolloutTargets : [],
      uniqueProjectsPlanned: new Set(requests.map((r) => r.projectIndex)).size,
      requests,
    };
  });

  return { config, effectiveSeed, rolloutTargets, phases };
}

/**
 * Generate the synthetic zero-sys ESM project worker sources (`index.mjs` + `version.mjs`).
 * Uses only standard Web Fetch API and optional `env.DATABASE` scoped to the project's own namespace.
 */
export function buildSyntheticWorkerModules(version, sqlMode = 'read') {
  const versionNum = assertInt('version', version, 1, 1000000);

  let sqlBlock = '    dbProbe = 0;';
  if (sqlMode === 'read') {
    sqlBlock = [
      '    if (route === \'data\') {',
      '      const qr = await env.DATABASE.query(\'SELECT ? AS project_id, 42 AS probe\', [projectId]);',
      '      const row = Array.isArray(qr && qr.rows) ? qr.rows[0] : null;',
      '      dbProbe = Array.isArray(row) ? Number(row[1]) : null;',
      '    }',
    ].join('\n');
  } else if (sqlMode === 'read-write') {
    sqlBlock = [
      '    if (route === \'data\') {',
      '      await env.DATABASE.query(\'CREATE TABLE IF NOT EXISTS pm0186_hits (k TEXT PRIMARY KEY, hits INTEGER NOT NULL)\');',
      '      await env.DATABASE.query(\'INSERT INTO pm0186_hits (k, hits) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET hits = hits + 1\', [projectId]);',
      '      const qr = await env.DATABASE.query(\'SELECT hits FROM pm0186_hits WHERE k = ?\', [projectId]);',
      '      const row = Array.isArray(qr && qr.rows) ? qr.rows[0] : null;',
      '      dbProbe = Array.isArray(row) ? Number(row[0]) : null;',
      '    }',
    ].join('\n');
  }

  const indexSource = [
    'import { MODULE_VERSION } from \'./version.mjs\';',
    '',
    'let contextInvocations = 0;',
    '',
    'export default {',
    '  async fetch(req, env) {',
    '    const cold = contextInvocations === 0;',
    '    contextInvocations += 1;',
    '    const url = new URL(req.url);',
    '    const projectId = (url.hostname.split(\'.\')[0] || \'unknown\').toLowerCase();',
    '    const route = url.pathname === \'/data\' ? \'data\' : \'render\';',
    '    let dbProbe = null;',
    sqlBlock,
    '    const headers = {',
    '      \'content-type\': route === \'data\' ? \'application/json\' : \'text/html; charset=utf-8\',',
    '      \'cache-control\': \'no-store\',',
    '      \'x-pm0186-project\': projectId,',
    '      \'x-pm0186-version\': String(MODULE_VERSION),',
    '      \'x-pm0186-cold\': cold ? \'1\' : \'0\',',
    '      \'x-pm0186-route\': route,',
    '    };',
    '    if (route === \'data\') {',
    '      return new Response(',
    '        JSON.stringify({ projectId, version: MODULE_VERSION, cold, route, dbProbe }),',
    '        { status: 200, headers },',
    '      );',
    '    }',
    '    const html = `<!doctype html><html><head><title>${projectId}:v${MODULE_VERSION}</title></head>`',
    '      + `<body><main data-project="${projectId}" data-version="${MODULE_VERSION}" data-cold="${cold ? \'1\' : \'0\'}">${projectId}</main></body></html>`;',
    '    return new Response(html, { status: 200, headers });',
    '  },',
    '};',
    '',
  ].join('\n');

  return {
    entry: 'index.mjs',
    modules: {
      'index.mjs': indexSource,
      'version.mjs': `export const MODULE_VERSION = ${versionNum};\n`,
    },
  };
}
