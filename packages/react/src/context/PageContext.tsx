import { useDi } from '@distrojs/react/di';
import { PAGE_MANAGER_TOKEN } from '@distrojs/runtime/client';

// the manager itself is framework-agnostic and lives in @distrojs/core;
// this entry keeps only the react-facing hook
export function usePage() {
  return useDi(PAGE_MANAGER_TOKEN).getCurrentPage();
}
