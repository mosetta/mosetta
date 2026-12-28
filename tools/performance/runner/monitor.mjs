import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const script = readFileSync(new URL('./monitor.py', import.meta.url)).toString('base64');
const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5',
  '-o', 'ServerAliveCountMax=3', 'vps10gb', 'python3 -u -c "import base64;exec(base64.b64decode(\'' + script + '\'))"'];

export function hostsFor(origins) {
  if (!Array.isArray(origins) || ![2, 10].includes(origins.length)) throw new Error('Expected two or ten stage fixtures');
  return Array.from(origins, (origin, index) => {
    const match = typeof origin === 'string' && /^https:\/\/stress-perf-([a-j])-[a-f0-9]{10}\.mosetta\.link$/.exec(origin);
    if (!match || match[1] !== 'abcdefghij'[index]) throw new Error('Expected ordered stage fixtures');
    return new URL(origin).hostname;
  });
}

export function preflight() {
  const { version, runtime } = JSON.parse(execFileSync('ssh', [...ssh, 'check'], { timeout: 20_000, encoding: 'utf8' }));
  if (!['edge-runtime', 'mosetta-rt'].includes(runtime) || !version) throw new Error('Unexpected stage runtime');
  return { version, runtime };
}

export async function monitor(origins, cleanup) {
  const process = spawn('ssh', [...ssh, ...hostsFor(origins)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const result = once(process, 'close').catch(() => [-1]);
  const lines = createInterface({ input: process.stdout });
  let restored = false;
  const state = { samples: [], last: Date.now(), healthy: true };
  cleanup.register('stage-route', async () => {
    process.stdin.end();
    const [code] = await result;
    if (code !== 0 || !restored) throw new Error('Could not confirm primary route cleanup');
  });
  return new Promise((resolve, reject) => {
    lines.on('line', line => {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        state.healthy = false;
        reject(new Error('Invalid monitor response'));
        return;
      }
      state.last = Date.now();
      if (row.ready) resolve(Object.assign(state, { version: row.ready, runtime: row.runtime }));
      else if (row.restored) restored = true;
      else {
        state.samples.push(row);
        if (row.freeMb < 1024) state.healthy = false;
      }
    });
    lines.once('close', () => {
      state.healthy = false;
      reject(new Error('Stage monitoring unavailable'));
    });
    process.once('error', reject);
  });
}
