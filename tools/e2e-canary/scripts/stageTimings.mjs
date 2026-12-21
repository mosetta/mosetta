import path from 'node:path';

// Step titles, API calls and error details can contain credentials. Only log
// source coordinates for explicit test.step blocks in the stage canaries.
export default class StageTimings {
  onStepEnd(_test, _result, step) {
    if (step.category !== 'test.step' || !step.location) return;
    const { file, line } = step.location;
    const name = path.basename(file);
    if (!/^[a-z0-9-]+\.spec\.mjs$/.test(name)) return;
    console.log(`[stage-step] ${name}:${line} ${step.duration}ms`);
  }
}
