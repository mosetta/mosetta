// Vitest globalSetup for the integration project: after the whole run, sweep ORPHANED workerd
// (ppid=1) left behind by killed test processes. Only orphans are matched — the developer's own
// dev server has a living parent and is never touched.
import { execSync } from 'node:child_process';

export function teardown() {
  try {
    execSync(`ps -axo pid=,ppid=,command= | awk '$2==1 && /workerd serve/ {print $1}' | xargs -n1 kill -9`,
      { stdio: 'ignore', shell: '/bin/bash' });
  } catch { /* nothing to sweep */ }
}
