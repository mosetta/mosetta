import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const knobs = {
  PROCESSES: ['processes', 1, 128],
  CPU_MS: ['cpuMs', 1, 3_600_000],
  STARTUP_CPU_MS: ['startupCpuMs', 1, 3_600_000],
  MEMORY_MB: ['memoryMb', 8, 3584],
  MAX_WARM: ['maxWarm', 1, 1024],
  MAX_REQUESTS_PER_PROCESS: ['maxRequestsPerProcess', 1, 10000000],
  MAX_SUBREQUESTS: ['maxSubrequests', 1, 1000000],
  MAX_ACTIVE: ['maxActive', 1, 1024],
  TIMEOUT_MS: ['timeoutMs', 10, 3_600_000],
};

// Only the image's pinned executable can use its bundled checksum. An operator
// replacing the executable must supply an independent digest.
export function workerdOptions(env, bundled = '/opt/mosetta/workerd') {
  if (env.EGRESS_URL || env.EGRESS_HOST) throw new Error('Legacy public proxy settings are unsupported');
  if (env.MOSETTA_VPS_RUNTIME !== undefined && env.MOSETTA_VPS_RUNTIME !== 'workerd') {
    throw new Error('Invalid MOSETTA_VPS_RUNTIME');
  }
  const binary = env.MOSETTA_WORKERD_BINARY ?? bundled;
  if (!binary || !isAbsolute(binary)) throw new Error('Expected an absolute MOSETTA_WORKERD_BINARY path');
  let sha256 = env.MOSETTA_WORKERD_SHA256;
  if (sha256 === undefined && env.MOSETTA_WORKERD_BINARY === undefined) {
    const manifest = readFileSync(bundled + '.sha256', 'utf8').trim();
    sha256 = /^([a-f0-9]{64})  workerd$/i.exec(manifest)?.[1];
  }
  if (!/^[a-f0-9]{64}$/i.test(sha256 ?? '')) throw new Error('Expected MOSETTA_WORKERD_SHA256');
  const options = { binary, sha256: sha256.toLowerCase() };
  for (const [suffix, [property, min, max]] of Object.entries(knobs)) {
    const key = 'MOSETTA_WORKERD_' + suffix;
    if (env[key] === undefined) continue;
    const value = Number(env[key]);
    if (!/^[1-9]\d*$/.test(env[key]) || value < min || value > max) throw new Error('Invalid ' + key);
    options[property] = value;
  }
  return options;
}

export function workerCommand(env, bundled) {
  const { binary, sha256 } = workerdOptions(env, bundled);
  return {
    executable: process.execPath,
    args: ['/app/deploy/vps/single/workerd-entry.mjs'],
    // Only the standalone Compose service may listen outside the container's loopback.
    env: { ...env, MOSETTA_WORKER_BIND: '127.0.0.1', MOSETTA_WORKERD_BINARY: binary, MOSETTA_WORKERD_SHA256: sha256 },
  };
}
