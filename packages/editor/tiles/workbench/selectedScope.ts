import { useRoute } from '@mosetta/react';
import { SCOPE_PARAM } from './workbenchAddress';
export { scopeHref, SCOPE_PARAM } from './workbenchAddress';

/** Explicit navigation context, independent of the URL or scope of an opened document. */
export function useSelectedScope(): string {
  const route = useRoute();
  return new URLSearchParams(route?.search ?? (typeof window === 'undefined' ? '' : window.location.search)).get(SCOPE_PARAM) ?? 'common';
}
