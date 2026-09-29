// Entry for executorContract.mjs: bundles the REAL fetch transport (not the FakeExecutor the hook
// harness substitutes) so the executor's error trichotomy is pinned against actual Response objects.
export { FetchServerActionExecutor } from '@mosetta/server-action/client';
export { JsonClientSerializer } from '@mosetta/server-action/core';
