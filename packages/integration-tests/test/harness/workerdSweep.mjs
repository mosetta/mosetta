// A worker process may be killed before afterAll. Only reap orphans whose
// temporary config belongs to this exact Vitest run, including parallel CI.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const run = randomUUID();
export function setup() {
  process.env.MOSETTA_TEST_WORKERD_RUN = run;
}

export function teardown() {
  if (process.platform === 'win32') return;
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  for (const row of rows.split('\n')) {
    const match = /^\s*(\d+)\s+1\s+.*workerd serve (.+) --experimental$/.exec(row);
    if (!match || !match[2].includes('/mosetta-workerd-' + run + '-')) continue;
    try { process.kill(Number(match[1]), 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  delete process.env.MOSETTA_TEST_WORKERD_RUN;
}
