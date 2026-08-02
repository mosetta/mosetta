// Entry for executorContract.mjs: bundles the REAL fetch transport (not the FakeExecutor the hook
// harness substitutes) so the executor's error trichotomy is pinned against actual Response objects.
export { FetchServerActionExecutor } from '@distrojs/server-action/client';
export { JsonClientSerializer } from '@distrojs/server-action/core';
