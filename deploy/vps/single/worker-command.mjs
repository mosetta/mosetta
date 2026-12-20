import { isAbsolute } from 'node:path';

const knobs = {
  PROCESSES: ['processes', 1, 128],
  CPU_MS: ['cpuMs', 1, 3_600_000],
  STARTUP_CPU_MS: ['startupCpuMs', 1, 3_600_000],
  MEMORY_MB: ['memoryMb', 8, 3584],
  MAX_WARM: ['maxWarm', 1, 1024],
  MAX_ACTIVE: ['maxActive', 1, 1024],
  TIMEOUT_MS: ['timeoutMs', 10, 3_600_000],
};

// The loader owns the defaults and verifies the mounted binary before opening its pool.
export function workerdOptions(env) {
  if (env.MOSETTA_VPS_RUNTIME !== 'workerd') throw new Error('Workerd requires explicit opt-in');
  const binary = env.MOSETTA_WORKERD_BINARY;
  const sha256 = env.MOSETTA_WORKERD_SHA256;
  if (!binary || !isAbsolute(binary)) throw new Error('Expected an absolute MOSETTA_WORKERD_BINARY path');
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

export function workerCommand(env) {
  switch (env.MOSETTA_VPS_RUNTIME) {
    case undefined:
    case 'edge-runtime':
      return {
        executable: 'edge-runtime',
        args: ['start', '--main-service', '/app/main', '--ip', '127.0.0.1', '--port', '9000', '--graceful-exit-timeout', '2'],
      };
    case 'workerd':
      workerdOptions(env);
      return { executable: process.execPath, args: ['/app/deploy/vps/single/workerd-entry.mjs'] };
    default:
      throw new Error('Invalid MOSETTA_VPS_RUNTIME');
  }
}
