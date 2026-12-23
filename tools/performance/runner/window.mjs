// Both jobs exist even on a manual Cloudflare-only dispatch. Unknown, pending,
// failed and rerun jobs must never be interpreted as a free VPS.
export function skippedVps({ jobs, event }) {
  if (event !== 'workflow_dispatch' || !Array.isArray(jobs)) return false;
  const vps = jobs.filter(job => job.name === 'Stage E2E (stage-vps)');
  if (vps.length !== 1 || vps[0].status !== 'completed' || vps[0].conclusion !== 'success') return false;
  const steps = vps[0].steps ?? [];
  const has = (name, result) => steps.some(step => step.name === name && step.conclusion === result);
  return has('Skip non-selected stage', 'success') && has('Run stage E2E suites (stage-vps)', 'skipped')
    && has('Record the code the stage serves', 'skipped');
}
